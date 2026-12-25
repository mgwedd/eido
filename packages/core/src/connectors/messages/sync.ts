import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type {
  GateMessagesPeople,
  GateMessagesPresent,
  GateMessagesPresentRequest,
  GateMessagesSyncPage,
  GateMessagesSyncRequest,
  MessagesMessage,
  MessagesSyncCursor,
} from "@eido/schemas"
import { getCursor, ingestBatch, purgeSourceRef } from "../../index/index"
import type { DocumentHeadChange, IndexedDocument } from "../../index/index"
import { writeQueueFor } from "../../db/write-queue"
import { stripInvisible } from "../mail/html-text"
import type { IngestEntities } from "../ingest-entity"
import { syncBehind } from "../sync-runs"
import { holdsOneTimeCode } from "./one-time-code"

// The Messages connector (ADR 0017, decision 6). The gate reads approved conversations through
// its reader; core asks for pages from its cursor, stores each message with text as one document,
// and removes Eido's copy of a message's text when the owner unsends or deletes it, when the
// reader redacts it, or when its conversation leaves the allowlist. A conversation opened after the
// cursor passed its messages is read from its start by history.ts.

export const MESSAGES_CONNECTOR = "messages"
export const MESSAGES_STREAM = "messages"
export const MESSAGES_MIME = "application/x-eido-message"
/** The page size asked of the gate: the most a page may hold. */
export const MESSAGES_PAGE_LIMIT = 500
/** The most guids one `present` request may name. */
export const MESSAGES_PRESENT_BATCH = 5000

/**
 * The gate's Messages routes core uses. Structural, so core never imports the gate's client and
 * tests use a fake; the gate's `createMessagesClient` satisfies it.
 */
export interface MessagesClient {
  /** `POST /messages/sync`: one page from `cursor` for the approved conversations. */
  sync(request: GateMessagesSyncRequest): Promise<GateMessagesSyncPage>
  /** `POST /messages/present`: which of `guids` are still in an approved conversation. */
  present(request: GateMessagesPresentRequest): Promise<GateMessagesPresent>
  /** `POST /messages/people`: who is in each approved conversation, with their names. */
  people(): Promise<GateMessagesPeople>
}

export interface MessagesSyncOptions {
  db: DatabaseSync
  client: Pick<MessagesClient, "sync">
  entities: Pick<IngestEntities, "getDefaultEntityId">
  /** Told what each page stored and removed once it is committed: a later one can still fail. */
  onPage?: (stored: PageCounts) => void
}

/** Message versions that were stored for the first time, and versions that lost their text. */
export interface PageCounts {
  ingested: number
  removed: number
}

export interface MessagesSyncResult {
  /** Pages read from the gate. */
  pages: number
  /** Messages the pages held. */
  messages: number
  /** Message versions stored for the first time. */
  ingested: number
  /** Message versions whose text was removed: edited, unsent, redacted or dropped. */
  removed: number
}

export interface MessagesPresentResult {
  /** Indexed messages asked about. */
  checked: number
  /** Message versions whose text was removed because the message is gone. */
  removed: number
}

/** The cursor stored from an earlier page, or null when there is none or it is unreadable. */
export function storedCursor(
  db: DatabaseSync,
  stream: string = MESSAGES_STREAM
): MessagesSyncCursor | null {
  const stored = getCursor(db, MESSAGES_CONNECTOR, stream)
  if (stored === null) return null
  let value: unknown
  try {
    value = JSON.parse(stored.cursor)
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null) return null
  const rowid: unknown = Reflect.get(value, "rowid")
  const changedAt: unknown = Reflect.get(value, "changedAt")
  if (
    typeof rowid !== "number" ||
    !Number.isSafeInteger(rowid) ||
    rowid < 0 ||
    typeof changedAt !== "string" ||
    !/^[0-9]{1,20}$/.test(changedAt)
  )
    return null
  return { rowid, changedAt }
}

// C0 and C1 controls other than tab and newline, the object replacement character chat.db puts
// where an attachment sat, and the replacement character for undecodable bytes.
function isNoise(char: string): boolean {
  const code = char.charCodeAt(0)
  if (code === 0x09 || code === 0x0a) return false
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xfffc ||
    code === 0xfffd
  )
}

/** Message text as it is indexed and shown: never trusted, so cleaned like mail. */
export function normalizeMessageText(text: string): string {
  const cleaned = stripInvisible(text.replace(/\r\n?/g, "\n").normalize("NFC"))
  return [...cleaned]
    .filter((char) => !isNoise(char))
    .join("")
    .trim()
}

/** The text a message version is indexed with, or null when it has none to keep. */
function messageText(message: MessagesMessage): string | null {
  if (message.content.kind !== "text") return null
  const text = normalizeMessageText(message.content.text)
  return text === "" ? null : text
}

/** A message as it may be stored: one with a one-time code is redacted, as the reader does it. */
function screened(message: MessagesMessage): MessagesMessage {
  const text = messageText(message)
  return text !== null && holdsOneTimeCode(text)
    ? { ...message, content: { kind: "redacted", reason: "verification-code" } }
    : message
}

/**
 * The document id: the digest of the canonical message, so a repeat is the same document. `copy`
 * counts how often a removed version came back with its conversation; the first has no such field.
 */
export function messageDigest(message: MessagesMessage, copy = 0): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        guid: message.guid,
        chat: message.chat,
        service: message.service,
        sender: message.sender ?? null,
        fromMe: message.fromMe,
        sentAt: message.sentAt,
        editedAt: message.editedAt ?? null,
        content: message.content,
        attachments: message.attachments,
        replyTo: message.replyTo ?? null,
        ...(copy === 0 ? {} : { copy }),
      })
    )
    .digest("hex")
}

function toDocument(
  message: MessagesMessage,
  sha256: string,
  body: string,
  entityId: string | null
): IndexedDocument {
  return {
    sha256,
    source: MESSAGES_CONNECTOR,
    sourceRef: message.guid,
    mime: MESSAGES_MIME,
    ...(entityId === null ? {} : { entityId }),
    body,
    occurredAt: message.sentAt,
    headers: { threadId: `${MESSAGES_CONNECTOR}:${message.chat}` },
    ...(message.sender === undefined
      ? {}
      : { names: [{ role: "from" as const, name: message.sender }] }),
  }
}

/** Reads which version of a message has its text now, or undefined when none has. */
function headReader(db: DatabaseSync): (guid: string) => string | undefined {
  const read = db.prepare(
    "SELECT sha256 FROM document_heads WHERE source = ? AND source_ref = ?"
  )
  return (guid) => {
    const head = read.get(MESSAGES_CONNECTOR, guid)?.["sha256"]
    return typeof head === "string" ? head : undefined
  }
}

/**
 * Says under which id a message version is stored, or undefined when there is nothing to store: it is
 * stored already, a later version replaced it, or the owner deleted or unsent the message. The rows
 * of a removed text stay and cannot be written again, so a text that comes back with its reopened
 * conversation is stored as a new copy.
 */
function versionReader(
  db: DatabaseSync
): (message: MessagesMessage, head: string | undefined) => string | undefined {
  const removed = db.prepare("SELECT 1 FROM message_removed WHERE guid = ?")
  const stored = db.prepare("SELECT 1 FROM documents WHERE sha256 = ?")
  return (message, head) => {
    if (removed.get(message.guid) !== undefined) return undefined
    for (let copy = 0; ; copy++) {
      const sha256 = messageDigest(message, copy)
      if (sha256 === head) return undefined
      if (stored.get(sha256) === undefined)
        return copy === 0 || head === undefined ? sha256 : undefined
    }
  }
}

function insertFacts(
  db: DatabaseSync,
  message: MessagesMessage,
  sha256: string
): void {
  db.prepare(
    `INSERT OR IGNORE INTO message_facts
       (sha256, guid, chat, service, sender, from_me, edited_at, reply_to, attachments_json, mac_rowid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sha256,
    message.guid,
    message.chat,
    message.service,
    message.sender ?? null,
    message.fromMe ? 1 : 0,
    message.editedAt ?? null,
    message.replyTo ?? null,
    JSON.stringify(message.attachments),
    message.rowid
  )
}

/** Keeps which of the owner's messages without text were sent. */
function recordAnswers(
  db: DatabaseSync,
  messages: Iterable<MessagesMessage>
): void {
  const add = db.prepare(
    "INSERT OR REPLACE INTO message_answers (guid, chat, sent_at) VALUES (?, ?, ?)"
  )
  const drop = db.prepare("DELETE FROM message_answers WHERE guid = ?")
  for (const message of messages)
    if (
      message.fromMe &&
      message.content.kind !== "unsent" &&
      messageText(message) === null
    )
      add.run(message.guid, message.chat, message.sentAt)
    else drop.run(message.guid)
}

/** Remembers that the owner deleted or unsent a message, so that no later read brings it back. */
function markRemoved(db: DatabaseSync, guid: string): void {
  db.prepare("INSERT OR IGNORE INTO message_removed (guid) VALUES (?)").run(
    guid
  )
}

/**
 * Brings the open conversations in line with a page: one that left the signed list loses its texts,
 * names and marks, and a new one gets a row. A read that starts at the null cursor reads every
 * conversation it names from the start; one that shows up later still has its history to read.
 */
function updateChats(
  db: DatabaseSync,
  open: ReadonlySet<string>,
  fromStart: boolean
): number {
  const known = new Set(
    db
      .prepare("SELECT chat FROM message_chats")
      .all()
      .map((row) => String(row["chat"]))
  )
  const add = db.prepare(
    "INSERT INTO message_chats (chat, history) VALUES (?, ?)"
  )
  for (const chat of open)
    if (!known.has(chat)) add.run(chat, fromStart ? "done" : "waiting")

  const guids = db.prepare(
    "SELECT DISTINCT guid FROM message_facts WHERE chat = ?"
  )
  const dropAnswers = db.prepare("DELETE FROM message_answers WHERE chat = ?")
  const dropChat = db.prepare("DELETE FROM message_chats WHERE chat = ?")
  let removed = 0
  for (const chat of known) {
    if (open.has(chat)) continue
    for (const row of guids.all(chat))
      removed += purgeSourceRef(db, MESSAGES_CONNECTOR, String(row["guid"]))
    dropAnswers.run(chat)
    dropChat.run(chat)
  }
  return removed
}

export interface PageTarget {
  stream: string
  /** The conversations whose messages are taken from the page; any other is left out. */
  chats: ReadonlySet<string>
  /** Runs in the page's transaction, after its messages; returns how many texts it removed. */
  settle: () => number
}

/** Store one page in one transaction; returns how many versions were new and how many removed. */
export function ingestPage(
  db: DatabaseSync,
  page: GateMessagesSyncPage,
  entityId: string | null,
  { stream, chats, settle }: PageTarget
): PageCounts {
  // The last version of each guid on the page is its current state.
  const current = new Map<string, MessagesMessage>()
  for (const message of page.messages)
    if (chats.has(message.chat)) current.set(message.guid, screened(message))
  // A version stored before is never made the head again. Only a version seen for the first time, or
  // one that comes back with its reopened conversation, moves the head.
  const versionOf = versionReader(db)
  const headOf = headReader(db)
  /** The messages whose text so far has to go. */
  const replaced = new Set<string>()
  const fresh: { message: MessagesMessage; doc: IndexedDocument }[] = []
  const withoutText: MessagesMessage[] = []
  for (const message of current.values()) {
    const text = messageText(message)
    const head = headOf(message.guid)
    const sha256 = text === null ? undefined : versionOf(message, head)
    if (text === null) withoutText.push(message)
    else if (sha256 === undefined) continue
    else
      fresh.push({ message, doc: toDocument(message, sha256, text, entityId) })
    if (head !== undefined) replaced.add(message.guid)
  }
  const heads: DocumentHeadChange[] = fresh.map(({ doc }) => ({
    source: MESSAGES_CONNECTOR,
    sourceRef: doc.sourceRef,
    sha256: doc.sha256,
  }))
  let removed = 0
  const result = ingestBatch(db, {
    connector: MESSAGES_CONNECTOR,
    stream,
    documents: fresh.map(({ doc }) => doc),
    heads,
    nextCursor: JSON.stringify(page.nextCursor),
    beforeCommit: () => {
      for (const { message, doc } of fresh) {
        insertFacts(db, message, doc.sha256)
        // An edit: the earlier versions' text goes.
        if (replaced.has(message.guid))
          removed += purgeSourceRef(db, MESSAGES_CONNECTOR, message.guid, {
            keep: doc.sha256,
          })
      }
      for (const { guid, content } of withoutText) {
        if (replaced.has(guid))
          removed += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
        if (content.kind === "unsent") markRemoved(db, guid)
      }
      recordAnswers(db, current.values())
      removed += settle()
    },
  })
  return { ingested: result.inserted, removed }
}

/**
 * Sync from the stored cursor until the gate says there is no more. Each page commits with its
 * cursor, so a failure resumes after the last page stored, and a repeated page changes nothing.
 */
export async function syncMessages({
  db,
  client,
  entities,
  onPage,
}: MessagesSyncOptions): Promise<MessagesSyncResult> {
  const entityId = await entities.getDefaultEntityId()
  if (storedCursor(db) === null) await syncBehind(db, MESSAGES_CONNECTOR)
  const result: MessagesSyncResult = {
    pages: 0,
    messages: 0,
    ingested: 0,
    removed: 0,
  }
  for (;;) {
    const cursor = storedCursor(db)
    const page = await client.sync({ cursor, limit: MESSAGES_PAGE_LIMIT })
    const open = new Set(page.conversations)
    const stored = await writeQueueFor(db).run(() =>
      ingestPage(db, page, entityId, {
        stream: MESSAGES_STREAM,
        chats: open,
        settle: () => updateChats(db, open, cursor === null),
      })
    )
    onPage?.(stored)
    result.pages++
    result.messages += page.messages.length
    result.ingested += stored.ingested
    result.removed += stored.removed
    if (!page.more) return result
  }
}

/** Guids whose current version still has its text, in guid order. */
function indexedGuids(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT source_ref FROM document_heads
       WHERE source = ? AND sha256 IS NOT NULL ORDER BY source_ref`
    )
    .all(MESSAGES_CONNECTOR)
    .map((row) => String(row["source_ref"]))
}

/**
 * Ask the gate which indexed messages are still in an approved conversation, at most
 * `MESSAGES_PRESENT_BATCH` at a time, and remove the text of every other one. One whose conversation
 * was open before and after was deleted by the owner and never comes back. The list can change
 * between two calls: a conversation that was not open both times is closed here, and the next sync
 * reads it from its start if it is open.
 */
export async function sweepDeletedMessages({
  db,
  client,
}: {
  db: DatabaseSync
  client: Pick<MessagesClient, "sync" | "present">
}): Promise<MessagesPresentResult> {
  const guids = indexedGuids(db)
  if (guids.length === 0) return { checked: 0, removed: 0 }
  // Only the list of conversations is read here: the messages stay for the next sync.
  const openNow = async (): Promise<string[]> =>
    (await client.sync({ cursor: storedCursor(db), limit: 1 })).conversations
  const before = new Set(await openNow())
  const gone: string[] = []
  for (let start = 0; start < guids.length; start += MESSAGES_PRESENT_BATCH) {
    const batch = guids.slice(start, start + MESSAGES_PRESENT_BATCH)
    const { present } = await client.present({ guids: batch })
    const kept = new Set(present)
    gone.push(...batch.filter((guid) => !kept.has(guid)))
  }
  if (gone.length === 0) return { checked: guids.length, removed: 0 }
  const open = new Set((await openNow()).filter((chat) => before.has(chat)))
  const removed = await writeQueueFor(db).run(() => {
    const chatOf = db.prepare(
      `SELECT f.chat FROM document_heads h JOIN message_facts f ON f.sha256 = h.sha256
       WHERE h.source = ? AND h.source_ref = ?`
    )
    let count = 0
    db.exec("BEGIN")
    try {
      for (const guid of gone) {
        const chat = chatOf.get(MESSAGES_CONNECTOR, guid)?.["chat"]
        if (typeof chat === "string" && open.has(chat)) markRemoved(db, guid)
        count += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
      }
      count += updateChats(db, open, false)
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
    return count
  })
  return { checked: guids.length, removed }
}
