import type { DatabaseSync } from "node:sqlite"
import { connectorMessageId } from "../connectors/mail/source-ref"
import { fingerprintThread, sha256Hex } from "../digest/fingerprint"
import { loadThread, threadKeyOf, threadSubjectId } from "../digest/thread"
import type { ThreadKey } from "../digest/thread"
import { parseAddress } from "../propose/draft-recipients"

// Which threads need a prepared reply, and who a reply goes to. All of it comes from the ledger and
// the stored headers; the model has no say in any of it.

/** A due date this close moves a thread ahead of newer mail. */
const URGENT_DAYS = 7
const DAY_MS = 86_400_000
const MAX_SUBJECT = 200

/** A connector thread with at least one open owed reply. */
export interface OwedThread {
  /** `threadSubjectId` of the thread: the key of its stored preparation. */
  ref: string
  key: ThreadKey
  /** The open owed rows on it, newest mail first. */
  obligationIds: number[]
  /** The mail the newest of those rows was made from. */
  anchorSha256: string
}

export interface ThreadMail {
  sha256: string
  /** What the mail is stored under: the connector's message id, as a rule (`connectorMessageId`). */
  sourceRef: string
  /** The Message-ID header, or the connector's id without one: what digest cites use. */
  messageId: string
  title: string
  date: string
  from: string
  to: string[]
  body: string
}

export interface ReplyTarget {
  to: string
  subject: string
  inReplyToMessageId: string
  sha256: string
}

/** The threads with an open owed reply: those due soon first, then the newest mail first. */
export function owedThreads(db: DatabaseSync, now: Date): OwedThread[] {
  const soon = new Date(now.getTime() + URGENT_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10)
  const due = new Map(
    db
      .prepare(
        `SELECT d.source, d.entity_id, t.thread_id, min(o.due_at) AS due
         FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
         JOIN document_text t ON t.sha256 = o.doc_id
         WHERE o.status = 'open' AND o.direction IS NULL AND o.due_at <= ?
           AND t.thread_id IS NOT NULL
         GROUP BY d.source, d.entity_id, t.thread_id`
      )
      .all(soon)
      .map((row) => [
        JSON.stringify([row["source"], row["entity_id"], row["thread_id"]]),
        String(row["due"]),
      ])
  )
  const threads = new Map<string, OwedThread>()
  const rows = db
    .prepare(
      `SELECT o.id, o.doc_id FROM obligations o
       JOIN document_text t ON t.sha256 = o.doc_id
       WHERE o.status = 'open' AND o.direction = 'owed'
       ORDER BY t.occurred_at DESC, o.id DESC`
    )
    .all()
  for (const row of rows) {
    const anchorSha256 = String(row["doc_id"])
    const key = threadKeyOf(db, anchorSha256)
    if (key === undefined) continue
    const ref = threadSubjectId(key)
    const known = threads.get(ref)
    if (known !== undefined) known.obligationIds.push(Number(row["id"]))
    else
      threads.set(ref, {
        ref,
        key,
        obligationIds: [Number(row["id"])],
        anchorSha256,
      })
  }
  // The sort is stable, so threads with the same urgency stay newest first.
  const urgency = (thread: OwedThread): string => due.get(thread.ref) ?? "~"
  return [...threads.values()].sort((a, b) =>
    urgency(a) < urgency(b) ? -1 : urgency(a) > urgency(b) ? 1 : 0
  )
}

/** The mails of a thread, oldest first, with their stored headers. */
export function threadMails(db: DatabaseSync, key: ThreadKey): ThreadMail[] {
  const thread = loadThread(db, key)
  if (thread?.subject.kind !== "thread") return []
  const document = db.prepare(
    `SELECT d.source_ref, t.title, t.occurred_at FROM documents d
     JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?`
  )
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  return thread.subject.messages.flatMap((message) => {
    const sha256 = thread.shaByMessageId.get(message.id)
    const row = sha256 === undefined ? undefined : document.get(sha256)
    if (sha256 === undefined || row === undefined) return []
    const people = addresses.all(sha256)
    const inRole = (role: string): string[] =>
      people
        .filter((person) => person["role"] === role)
        .map((person) => String(person["address"]))
    return [
      {
        sha256,
        sourceRef: String(row["source_ref"]),
        messageId: message.id,
        title: typeof row["title"] === "string" ? row["title"] : "",
        date: typeof row["occurred_at"] === "string" ? row["occurred_at"] : "",
        from: inRole("from")[0] ?? "",
        to: [...inRole("to"), ...inRole("cc")],
        body: message.body,
      },
    ]
  })
}

/**
 * Who the reply goes to: the sender of the mail the obligation was made from, on their newest mail
 * in the thread. Undefined when that sender has no usable address.
 */
export function replyTarget(
  mails: readonly ThreadMail[],
  anchorSha256: string
): ReplyTarget | undefined {
  const anchor = mails.find((mail) => mail.sha256 === anchorSha256)
  const to = anchor === undefined ? null : parseAddress(anchor.from)
  if (to === null) return undefined
  const newest = mails.filter((mail) => parseAddress(mail.from) === to).at(-1)
  // The anchor itself is from `to`, so there always is one.
  if (newest === undefined) return undefined
  const title = newest.title.trim()
  return {
    to,
    subject: (/^re:/i.test(title) ? title : `Re: ${title}`)
      .slice(0, MAX_SUBJECT)
      .trim(),
    inReplyToMessageId: connectorMessageId(newest.sourceRef, newest.sha256),
    sha256: newest.sha256,
  }
}

/** The thread's raw fingerprint, the one its stored digest carries. */
export const threadFingerprint = (mails: readonly ThreadMail[]): string =>
  fingerprintThread(
    mails.map((mail) => ({
      id: mail.messageId,
      bodySha256: sha256Hex(mail.body),
    }))
  )

/** What a preparation depends on: the thread's text and who the reply goes to. */
export const replyFingerprint = (
  mails: readonly ThreadMail[],
  target: ReplyTarget | undefined
): string => sha256Hex(`${threadFingerprint(mails)}\0${target?.to ?? ""}`)
