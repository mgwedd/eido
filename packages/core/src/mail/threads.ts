import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailRow } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { threadSubjectId } from "../digest/thread"
import type { ThreadKey } from "../digest/thread"
import { counterpartyReader } from "../index/counterparty"
import { chatOf } from "../prepared/conversation"
import { HAS_ATTACHMENT, IS_MAIL, LEFT_INBOX, UNREAD } from "./filter"
import { senderKey } from "./marks"

// The threads and text conversations of the Mail list, read whole for the ones a list names (#1425).

const MAX_TEXT = 300
const MAX_ADDRESS = 320

/** Where a message belongs: its thread, or the message alone when it states none. */
export interface Place {
  ref: string
  key: ThreadKey | null
  sha256: string
}

type Row = Record<string, unknown>
const string = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null

/** The place of a row with `sha256`, `source`, `entity_id` and `thread_id`. */
export function placeOf(row: Row): Place {
  const sha256 = String(row["sha256"])
  const threadId = string(row["thread_id"])
  if (threadId === null) return { ref: sha256, key: null, sha256 }
  const key = {
    source: String(row["source"]),
    entityId: string(row["entity_id"]),
    threadId,
  }
  return { ref: threadSubjectId(key), key, sha256 }
}

export interface ThreadMessage {
  sha256: string
  date: string | null
  /** The From address or the handle; null when the message names none, as the owner's own text. */
  sender: string | null
  own: boolean
}

export interface MailThread {
  kind: "mail" | "text"
  /** The id of a text conversation. */
  chat?: string
  messages: number
  newest: ThreadMessage
  /** The newest message the owner did not write. */
  received: ThreadMessage | null
  /** The newest message is known to have left the inbox. */
  left: boolean
  /** Null when it is not known, which is never the same as read. */
  unread: boolean | null
  attachment: boolean
}

const MEMBER = `t.sha256, d.source, d.entity_id, t.thread_id, t.occurred_at`

/** The threads of these places, by ref. A place with no message left has none. */
export function readThreads(
  db: DatabaseSync,
  places: readonly Place[],
  own: ReadonlySet<string>
): Map<string, MailThread> {
  const wanted = new Set(places.map(({ ref }) => ref))
  const threads = new Map<string, MailThread>()
  const threadIds = new Set(
    places.flatMap(({ key }) =>
      key === null || key.source === MESSAGES_CONNECTOR ? [] : [key.threadId]
    )
  )
  const alone = places.flatMap(({ key, sha256 }) =>
    key === null ? [sha256] : []
  )
  const mails = db
    .prepare(
      `SELECT ${MEMBER}, ${UNREAD} AS unread, ${LEFT_INBOX} AS gone,
         ${HAS_ATTACHMENT} AS attachment,
         (SELECT address FROM mail_addresses a WHERE a.sha256 = t.sha256 AND a.role = 'from'
            ORDER BY a.position LIMIT 1) AS sender
       FROM document_text t JOIN documents d ON d.sha256 = t.sha256
       WHERE (t.thread_id IN (SELECT value FROM json_each(?))
           OR t.sha256 IN (SELECT value FROM json_each(?)))
         AND ${IS_MAIL}
       ORDER BY COALESCE(t.occurred_at, ''), d.ingested_at, d.sha256`
    )
    .all(JSON.stringify([...threadIds]), JSON.stringify(alone))
  for (const row of mails) {
    const { ref } = placeOf(row)
    if (!wanted.has(ref)) continue
    const sender = string(row["sender"])
    const message: ThreadMessage = {
      sha256: String(row["sha256"]),
      date: string(row["occurred_at"]),
      sender,
      own: sender !== null && own.has(senderKey(sender)),
    }
    const before = threads.get(ref)
    const state = row["unread"]
    threads.set(ref, {
      kind: "mail",
      messages: (before?.messages ?? 0) + 1,
      newest: message,
      received: message.own ? (before?.received ?? null) : message,
      left: row["gone"] === 1,
      // One unread mail is enough; read is only said of the newest mail that came in.
      unread: message.own
        ? (before?.unread ?? null)
        : before?.unread === true || state === 1
          ? true
          : state === 0
            ? false
            : null,
      attachment: before?.attachment === true || row["attachment"] === 1,
    })
  }

  // At most two rows, theirs and the owner's: SQLite takes a group's other columns from the row that
  // has its max().
  const conversation = db.prepare(
    `SELECT f.sha256, f.sender, f.from_me, max(t.occurred_at) AS occurred_at,
       count(*) AS messages, total(f.attachments_json <> '[]') AS attachments
     FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
     JOIN documents d ON d.sha256 = f.sha256
     WHERE f.chat = ? AND d.entity_id IS ? GROUP BY f.from_me
     ORDER BY occurred_at DESC, f.from_me DESC`
  )
  const toText = (row: Row): ThreadMessage => ({
    sha256: String(row["sha256"]),
    date: string(row["occurred_at"]),
    sender: string(row["sender"]),
    own: row["from_me"] === 1,
  })
  for (const { ref, key } of places) {
    if (key?.source !== MESSAGES_CONNECTOR || threads.has(ref)) continue
    const chat = chatOf(key)
    const rows = conversation.all(chat, key.entityId)
    const [newest] = rows
    if (newest === undefined) continue
    const received = rows.find((row) => row["from_me"] === 0)
    const total = (column: string): number =>
      rows.reduce((sum, row) => sum + Number(row[column]), 0)
    threads.set(ref, {
      kind: "text",
      chat,
      messages: total("messages"),
      newest: toText(newest),
      received: received === undefined ? null : toText(received),
      left: false,
      unread: null,
      attachment: total("attachments") > 0,
    })
  }
  return threads
}

/** The first line of a text that says anything, or the subject of a mail. */
const headline = (row: Row | undefined, kind: "mail" | "text"): string | null =>
  (kind === "mail"
    ? (string(row?.["title"]) ?? "")
    : (/\S.*/u.exec(string(row?.["body"]) ?? "")?.[0] ?? "")
  )
    .trim()
    .slice(0, MAX_TEXT) || null

export const shortAddress = (address: string): string =>
  address.slice(0, MAX_ADDRESS)

export interface MessageReader {
  /** The subject, or a text's first line. */
  headline: (sha256: string, kind: "mail" | "text") => string | null
  /** The mailbox a mail is in; the asked-for one when it is in several. */
  account: (sha256: string) => string | null
  party: (
    message: Pick<ThreadMessage, "sha256" | "sender">
  ) => CoreApiMailRow["sender"]
  row: (thread: MailThread) => CoreApiMailRow
}

/** Reads what a row shows of single messages, with its statements prepared once. */
export function messageReader(
  db: DatabaseSync,
  wantedAccount: string | null
): MessageReader {
  const text = db.prepare(
    "SELECT title, substr(body, 1, 2000) AS body FROM document_text WHERE sha256 = ?"
  )
  const mailboxes = db.prepare(
    "SELECT mailbox_id FROM mail_message_mailboxes WHERE sha256 = ? ORDER BY mailbox_id = ? DESC, mailbox_id LIMIT 1"
  )
  const nameOf = counterpartyReader(db)
  const reader: MessageReader = {
    headline: (sha256, kind) => headline(text.get(sha256), kind),
    account: (sha256) =>
      string(mailboxes.get(sha256, wantedAccount)?.["mailbox_id"]),
    party: ({ sha256, sender }) => ({
      name: nameOf(sha256, sender, "owed"),
      address: sender === null ? null : shortAddress(sender),
    }),
    row: (thread) => ({
      kind: thread.kind,
      ...(thread.chat === undefined ? {} : { chat: thread.chat }),
      documentId: thread.newest.sha256,
      sender: reader.party(thread.received ?? thread.newest),
      subject: reader.headline(thread.newest.sha256, thread.kind),
      date: thread.newest.date,
      account: reader.account(thread.newest.sha256),
      messages: thread.messages,
      unread: thread.unread,
      attachment: thread.attachment,
    }),
  }
  return reader
}
