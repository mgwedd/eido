import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantLookReplies } from "@eido/schemas"
import type { AssistantWorkJob } from "@eido/gate"
import { GMAIL_CONNECTOR, GMAIL_SOURCE } from "../connectors/gmail/routes"
import { CONNECTOR_NAME as PROTON_CONNECTOR } from "../connectors/proton/manifest"
import { CONNECTOR as PROTON_SOURCE } from "../connectors/proton/sync"
import { storedAddresses } from "../connectors/reply-target"
import type { StoredAddress } from "../connectors/reply-target"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import type { MailSignalKind } from "../index/mail-signals"
import type { SenderReader } from "../access/senders"

// Which indexed mail answers an email the owner approved together with hearing the replies (ADR
// 0026). A reply names one of the sent messages in its headers, is surely from exactly one address
// the email went to, and reached the same account. Mail that only looks like an answer is never
// described: all that is said of it is that there is some. Of mail from someone the owner closed not
// even that is said.

export type LookRepliesJob = Extract<
  AssistantWorkJob["job"],
  { kind: "look_replies" }
>
export type RepliesWanted = LookRepliesJob["conversations"][number]

export type FoundReply = {
  sha256: string
  /** `documents.source_ref`, which its attachments name. */
  sourceRef: string
}

/** What an answer names so that it stays in the thread. */
export type ReplyThread = NonNullable<
  GateAssistantLookReplies["conversations"][number]["thread"]
>

export type FoundReplies = {
  /** Newest first. */
  replies: FoundReply[]
  /** Mail that may be an answer but does not count as one. */
  maybe: boolean
  /** Of the newest reply, or of the email itself while there is none. */
  thread?: ReplyThread
}

/** A mail program's clock may run behind the gate's by this much. */
export const CLOCK_SKEW_MS = 5 * 60_000
/** The most Message-IDs an answer names before the one it answers. */
const MAX_REFERENCES = 20
/** A Message-ID that can stand in a header as it is: it came from somebody else. */
const PLAIN_ID = /^[!-;=?-~]{1,996}$/

const SOURCES: Readonly<Record<string, string>> = {
  [GMAIL_CONNECTOR]: GMAIL_SOURCE,
  [PROTON_CONNECTOR]: PROTON_SOURCE,
}

/**
 * What the sender checks found that makes the From address not to be believed. `authorOf` asks for
 * less, since mail in general has to be readable: here the owner named the few who may answer.
 */
const FORGED: readonly MailSignalKind[] = [
  "spf_fail",
  "dkim_fail",
  "dmarc_fail",
  "display_name_address",
  "punycode_domain",
  "mixed_script_domain",
  "lookalike_domain",
]

type Mail = {
  sha256: string
  sourceRef: string
  /** The order it was stored in. */
  stored: number
  messageId: string | null
  /** The Message-IDs its References name, in their order. */
  references: readonly string[]
  /** Every one its In-Reply-To and References name. */
  answers: ReadonlySet<string>
  threadId: string | null
  subject: string
  /** Milliseconds, NaN when the date cannot be read. */
  at: number
}

const lower = (address: string): string => address.trim().toLowerCase()
const textOf = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null

/** The Message-IDs in a header, without their angle brackets. */
function messageIds(header: string): string[] {
  const bracketed = [...header.matchAll(/<([^<>\s]+)>/gu)].map(
    (match) => match[1] ?? ""
  )
  return bracketed.length > 0
    ? bracketed
    : header.split(/[\s<>]+/u).filter((id) => id !== "")
}

function references(value: unknown): string[] {
  const stored = textOf(value)
  if (stored === null) return []
  const parsed: unknown = JSON.parse(stored)
  return Array.isArray(parsed)
    ? parsed.filter((item) => typeof item === "string")
    : []
}

const PREFIX =
  /^(?:re|fwd?|aw|wg|sv|rv|tr|ref|res|enc|antw|doorst|r|i)\s?(?:\[\d{1,3}\])?\s?:\s*/iu

/** A subject without its "Re:" and "Fwd:" prefixes, for comparing. */
export function bareSubject(subject: string): string {
  let rest = subject.trim().slice(0, 1000)
  for (;;) {
    const prefix = PREFIX.exec(rest)?.[0]
    if (prefix === undefined) break
    rest = rest.slice(prefix.length)
  }
  return rest.replace(/\s+/gu, " ").toLowerCase()
}

/** Every mail of a source from `since` on, with what its headers say. The bodies are not read. */
function mailSince(db: DatabaseSync, source: string, since: Date): Mail[] {
  return db
    .prepare(
      `SELECT d.sha256, d.source_ref, d.rowid AS stored, t.title, t.occurred_at,
         t.message_id, t.in_reply_to, t.references_json, t.thread_id
       FROM document_text t JOIN documents d ON d.sha256 = t.sha256
       WHERE t.occurred_at >= ? AND t.attachment_of IS NULL
         AND d.source = ? AND d.mime = 'message/rfc822' AND ${LIVE_DOCUMENT_PREDICATE}
         AND NOT EXISTS (SELECT 1 FROM document_heads gone WHERE gone.source = d.source
           AND gone.source_ref = d.source_ref AND gone.sha256 IS NOT d.sha256)`
    )
    .all(since.toISOString(), source)
    .map((row) => mailOf(row))
}

function mailOf(row: Record<string, unknown>): Mail {
  const named = references(row["references_json"]).flatMap(messageIds)
  return {
    sha256: String(row["sha256"]),
    sourceRef: String(row["source_ref"]),
    stored: Number(row["stored"]),
    messageId: messageIds(textOf(row["message_id"]) ?? "")[0] ?? null,
    references: named,
    answers: new Set([
      ...messageIds(textOf(row["in_reply_to"]) ?? ""),
      ...named,
    ]),
    threadId: textOf(row["thread_id"]),
    subject: bareSubject(textOf(row["title"]) ?? ""),
    at: Date.parse(String(row["occurred_at"])),
  }
}

/** The thread an answer to this mail goes on with, when its ids can stand in a header. */
function threadOf(
  {
    messageId,
    references: before,
    threadId,
  }: Pick<Mail, "messageId" | "references" | "threadId">,
  source: string
): ReplyThread | undefined {
  if (messageId === null || !PLAIN_ID.test(messageId)) return undefined
  const known = before
    .filter((id) => PLAIN_ID.test(id) && id !== messageId)
    .slice(-MAX_REFERENCES)
  const gmail = source === GMAIL_SOURCE ? threadId : null
  return {
    messageId: `<${messageId}>`,
    ...(known.length === 0 ? {} : { references: known.map((id) => `<${id}>`) }),
    ...(gmail !== null && /^[0-9A-Za-z]{1,64}$/.test(gmail)
      ? { threadId: gmail }
      : {}),
  }
}

type Sent = {
  /** The Message-IDs a reply may name. */
  messageIds: Set<string>
  documents: Set<string>
  threads: Set<string>
  subjects: Set<string>
  /** The accounts it was sent from, empty when that is not known. */
  mailboxes: Set<string>
  thread?: ReplyThread
}

function mailboxesOf(db: DatabaseSync, sha256: string): string[] {
  return db
    .prepare(
      "SELECT mailbox_id FROM mail_message_mailboxes WHERE sha256 = ? ORDER BY mailbox_id"
    )
    .all(sha256)
    .map((row) => String(row["mailbox_id"]))
}

/**
 * The sent messages of a conversation as the index knows them. Gmail names a message by its own id,
 * so until its sent copy is indexed nothing can be matched to it. Proton Mail names it by its
 * Message-ID, which is what a reply carries.
 */
function sentMessages(
  db: DatabaseSync,
  source: string,
  ids: readonly string[]
): Sent {
  const sent: Sent = {
    messageIds: new Set(),
    documents: new Set(),
    threads: new Set(),
    subjects: new Set(),
    mailboxes: new Set(),
  }
  const gmail = source === GMAIL_SOURCE
  const find = db.prepare(
    `SELECT d.sha256, d.source_ref, d.rowid AS stored, t.title, t.occurred_at,
       t.message_id, t.in_reply_to, t.references_json, t.thread_id
     FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE ${gmail ? "d.source_ref" : "t.message_id"} IN (?, ?)
       AND d.source = ? AND d.mime = 'message/rfc822'
       -- Anyone who got the email can put its Message-ID on a mail of their own.
       ${gmail ? "" : "AND EXISTS (SELECT 1 FROM mail_sent s WHERE s.sha256 = d.sha256)"}`
  )
  for (const id of ids) {
    const [bare = ""] = gmail ? [id] : messageIds(id)
    if (bare === "") continue
    if (!gmail) {
      sent.messageIds.add(bare)
      const thread = threadOf(
        { messageId: bare, references: [], threadId: null },
        source
      )
      if (thread !== undefined) sent.thread = thread
    }
    for (const row of find.all(bare, gmail ? bare : `<${bare}>`, source)) {
      const sha256 = String(row["sha256"])
      const own = threadOf(mailOf(row), source)
      if (own !== undefined) sent.thread = own
      sent.documents.add(sha256)
      for (const known of messageIds(textOf(row["message_id"]) ?? ""))
        sent.messageIds.add(known)
      // A Proton thread id is made from the same headers, so it would add nothing.
      const thread = gmail ? textOf(row["thread_id"]) : null
      if (thread !== null) sent.threads.add(thread)
      const subject = bareSubject(textOf(row["title"]) ?? "")
      if (subject !== "") sent.subjects.add(subject)
      for (const mailbox of mailboxesOf(db, sha256)) sent.mailboxes.add(mailbox)
    }
  }
  return sent
}

const fromOf = (addresses: readonly StoredAddress[]): string[] =>
  addresses.filter(({ role }) => role === "from").map((a) => lower(a.address))

function forged(db: DatabaseSync, sha256: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM mail_message_signals
         WHERE sha256 = ? AND kind IN (SELECT value FROM json_each(?)) LIMIT 1`
      )
      .get(sha256, JSON.stringify(FORGED)) !== undefined
  )
}

export type ReplySenders = {
  /** The owner's own addresses, in lower case. Mail from one of them is never a reply. */
  own: ReadonlySet<string>
  /** Who a mail is surely from, as the access rules ask it. */
  authorOf: SenderReader["authorOf"]
}

function conversationReplies(
  db: DatabaseSync,
  source: string,
  mails: readonly Mail[],
  wanted: RepliesWanted,
  { own, authorOf }: ReplySenders
): FoundReplies {
  const sent = sentMessages(db, source, wanted.sent)
  const people = new Set(wanted.people.map(lower))
  const closed = new Set(wanted.closed.map(lower))
  const since = Date.parse(wanted.since) - CLOCK_SKEW_MS
  const counted: (Mail & { from: string })[] = []
  const doubtful: { rfcId: string | null; from: string | undefined }[] = []
  for (const mail of mails) {
    // A date nobody can read is not after anything, but the mail may still be an answer.
    if (mail.at < since || sent.documents.has(mail.sha256)) continue
    const names = [...mail.answers].some((id) => sent.messageIds.has(id))
    const near =
      names || (mail.threadId !== null && sent.threads.has(mail.threadId))
    if (!near && !sent.subjects.has(mail.subject)) continue
    if (
      sent.mailboxes.size > 0 &&
      !mailboxesOf(db, mail.sha256).some((box) => sent.mailboxes.has(box))
    )
      continue
    const from = fromOf(storedAddresses(db, mail.sha256))
    if (from.some((address) => own.has(address) || closed.has(address)))
      continue
    const [only = ""] = from
    if (
      names &&
      from.length === 1 &&
      people.has(only) &&
      !Number.isNaN(mail.at) &&
      authorOf(mail.sha256)?.address === only &&
      !forged(db, mail.sha256)
    )
      counted.push({ ...mail, from: only })
    else if (near || from.some((address) => people.has(address)))
      doubtful.push({ rfcId: mail.messageId, from: from[0] })
  }
  // The copy stored first stands for the others, so one that comes later is no new reply.
  const copies = new Map<string, (typeof counted)[number]>()
  const keyOf = (rfcId: string, from: string | undefined): string =>
    JSON.stringify([rfcId, from])
  for (const reply of counted.sort((a, b) => a.stored - b.stored)) {
    const key =
      reply.messageId === null
        ? reply.sha256
        : keyOf(reply.messageId, reply.from)
    if (!copies.has(key)) copies.set(key, reply)
  }
  const replies = [...copies.values()].sort(
    (a, b) => b.at - a.at || b.stored - a.stored
  )
  const [newest] = replies
  const thread =
    (newest === undefined ? undefined : threadOf(newest, source)) ?? sent.thread
  return {
    replies: replies.map(({ sha256, sourceRef }) => ({ sha256, sourceRef })),
    maybe: doubtful.some(
      ({ rfcId, from }) => rfcId === null || !copies.has(keyOf(rfcId, from))
    ),
    ...(thread === undefined ? {} : { thread }),
  }
}

/** What came back in each conversation, in the job's order. */
export function findReplies(
  db: DatabaseSync,
  conversations: readonly RepliesWanted[],
  senders: ReplySenders
): FoundReplies[] {
  // One read of an account's mail serves every conversation on it.
  const bySource = new Map<string, Mail[]>()
  const starts = new Map<string, number>()
  for (const { connector, since } of conversations) {
    const source = SOURCES[connector]
    const start = Date.parse(since)
    if (source === undefined || Number.isNaN(start)) continue
    starts.set(source, Math.min(starts.get(source) ?? Infinity, start))
  }
  for (const [source, start] of starts)
    bySource.set(source, mailSince(db, source, new Date(start - CLOCK_SKEW_MS)))
  return conversations.map((wanted) => {
    const source = SOURCES[wanted.connector]
    const mails = source === undefined ? undefined : bySource.get(source)
    return source === undefined ||
      mails === undefined ||
      Number.isNaN(Date.parse(wanted.since))
      ? { replies: [], maybe: false }
      : conversationReplies(db, source, mails, wanted, senders)
  })
}
