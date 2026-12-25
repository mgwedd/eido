import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type {
  GateMessagesPresent,
  GateMessagesPresentRequest,
  GateMessagesSyncPage,
  GateMessagesSyncRequest,
  MessagesMessage,
  MessagesSyncCursor,
} from "@eido/schemas"
import { getCursor, ingestBatch, purgeSourceRef } from "../../index/index"
import type { DocumentHeadChange, IndexedDocument } from "../../index/index"
import { stripInvisible } from "../mail/html-text"
import type { IngestEntities } from "../ingest-entity"
import { syncBehind } from "../sync-runs"

// The Messages connector (ADR 0017, decision 6). The gate reads approved conversations through
// its reader; core asks for pages from its cursor, stores each message with text as one document,
// and removes Eido's copy of a message's text when the owner unsends or deletes it, when the
// reader redacts it, or when its conversation leaves the allowlist.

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
}

export interface MessagesSyncOptions {
  db: DatabaseSync
  client: MessagesClient
  entities: Pick<IngestEntities, "getDefaultEntityId">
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
export function storedCursor(db: DatabaseSync): MessagesSyncCursor | null {
  const stored = getCursor(db, MESSAGES_CONNECTOR, MESSAGES_STREAM)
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

/** The document id: the digest of the canonical message, so a repeat is the same document. */
export function messageDigest(message: MessagesMessage): string {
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
      })
    )
    .digest("hex")
}

function toDocument(
  message: MessagesMessage,
  body: string,
  entityId: string | null
): IndexedDocument {
  return {
    sha256: messageDigest(message),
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

function storedShas(db: DatabaseSync, shas: readonly string[]): Set<string> {
  if (shas.length === 0) return new Set()
  return new Set(
    db
      .prepare(
        "SELECT sha256 FROM documents WHERE sha256 IN (SELECT value FROM json_each(?))"
      )
      .all(JSON.stringify(shas))
      .map((row) => String(row["sha256"]))
  )
}

function insertFacts(
  db: DatabaseSync,
  message: MessagesMessage,
  sha256: string
): void {
  db.prepare(
    `INSERT OR IGNORE INTO message_facts
       (sha256, guid, chat, service, sender, from_me, edited_at, reply_to, attachments_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sha256,
    message.guid,
    message.chat,
    message.service,
    message.sender ?? null,
    message.fromMe ? 1 : 0,
    message.editedAt ?? null,
    message.replyTo ?? null,
    JSON.stringify(message.attachments)
  )
}

/** Keeps which of the owner's messages without text were sent, for approved conversations only. */
function recordAnswers(
  db: DatabaseSync,
  messages: Iterable<MessagesMessage>,
  approved: readonly string[]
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
  db.prepare(
    "DELETE FROM message_answers WHERE chat NOT IN (SELECT value FROM json_each(?))"
  ).run(JSON.stringify(approved))
}

/** Guids indexed from conversations that are not in `approved`. */
function droppedGuids(db: DatabaseSync, approved: readonly string[]): string[] {
  return db
    .prepare(
      `SELECT DISTINCT guid FROM message_facts
       WHERE chat NOT IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(approved))
    .map((row) => String(row["guid"]))
}

/** Store one page in one transaction; returns how many versions were new and how many removed. */
function ingestPage(
  db: DatabaseSync,
  page: GateMessagesSyncPage,
  entityId: string | null
): { ingested: number; removed: number } {
  // The last version of each guid on the page is its current state.
  const current = new Map<string, MessagesMessage>()
  for (const message of page.messages) current.set(message.guid, message)
  const withText: { message: MessagesMessage; doc: IndexedDocument }[] = []
  const withoutText: string[] = []
  for (const message of current.values()) {
    const text = messageText(message)
    if (text === null) withoutText.push(message.guid)
    else withText.push({ message, doc: toDocument(message, text, entityId) })
  }
  // A version stored before is never made the head again: if its text was removed, it stays
  // removed. Only a version seen for the first time moves the head.
  const known = storedShas(
    db,
    withText.map(({ doc }) => doc.sha256)
  )
  const fresh = withText.filter(({ doc }) => !known.has(doc.sha256))
  const heads: DocumentHeadChange[] = fresh.map(({ doc }) => ({
    source: MESSAGES_CONNECTOR,
    sourceRef: doc.sourceRef,
    sha256: doc.sha256,
  }))
  let removed = 0
  const result = ingestBatch(db, {
    connector: MESSAGES_CONNECTOR,
    stream: MESSAGES_STREAM,
    documents: fresh.map(({ doc }) => doc),
    heads,
    nextCursor: JSON.stringify(page.nextCursor),
    beforeCommit: () => {
      for (const { message, doc } of fresh) {
        insertFacts(db, message, doc.sha256)
        // An edit: the earlier versions' text goes.
        removed += purgeSourceRef(db, MESSAGES_CONNECTOR, message.guid, {
          keep: doc.sha256,
        })
      }
      for (const guid of withoutText)
        removed += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
      for (const guid of droppedGuids(db, page.conversations))
        removed += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
      recordAnswers(db, current.values(), page.conversations)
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
    const page = await client.sync({
      cursor: storedCursor(db),
      limit: MESSAGES_PAGE_LIMIT,
    })
    const stored = ingestPage(db, page, entityId)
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
 * `MESSAGES_PRESENT_BATCH` at a time, and remove the text of every other one: the owner deleted
 * it, or its conversation left the allowlist.
 */
export async function sweepDeletedMessages({
  db,
  client,
}: Pick<MessagesSyncOptions, "db" | "client">): Promise<MessagesPresentResult> {
  const guids = indexedGuids(db)
  let removed = 0
  for (let start = 0; start < guids.length; start += MESSAGES_PRESENT_BATCH) {
    const batch = guids.slice(start, start + MESSAGES_PRESENT_BATCH)
    const { present } = await client.present({ guids: batch })
    const kept = new Set(present)
    const gone = batch.filter((guid) => !kept.has(guid))
    if (gone.length === 0) continue
    db.exec("BEGIN")
    try {
      for (const guid of gone)
        removed += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return { checked: guids.length, removed }
}
