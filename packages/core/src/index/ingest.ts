import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { UNREAD_MIME } from "../connectors/mail/parse"
import type { MailSignal } from "./mail-signals"
import { pageOffsetsInBody } from "./page-offsets"
import type { PageText } from "./page-offsets"
import { soundex, tokenize } from "./text"

export type MailAddressRole =
  "from" | "sender" | "reply_to" | "to" | "cc" | "bcc"

export interface IndexedDocument {
  sha256: string
  source: string
  sourceRef: string
  mime: string
  entityId?: string
  blobPath?: string
  title?: string
  body: string
  /** Parser-confirmed pages; absent means source page provenance is unavailable. */
  pages?: { page: number; text: string }[]
  occurredAt?: string
  headers?: {
    messageId?: string
    inReplyTo?: string
    references?: string[]
    threadId?: string
    attachmentOf?: string
  }
  names?: { role: "from" | "to" | "cc"; name: string }[]
  /** Header addresses of a mail message, in header order within each role. */
  addresses?: { role: MailAddressRole; address: string }[]
  /** Parsed facts that distinguish known absence from legacy records not parsed with these fields. */
  mailFacts?: {
    listUnsubscribe: boolean
    autoSubmitted?: string
    precedence?: string
    /** SHA-256 of what the mail says and brings, to know it again when other headers are on it. */
    contentHash?: string
    /** Whether the mail held characters that hide text, which its stored text does not. */
    hiddenText?: boolean
  }
  /** Phishing signals computed when the message was parsed; absent or empty means none. */
  mailSignals?: MailSignal[]
  /** Whether the provider's own check shows that a mail is from its From address. */
  senderVouched?: boolean
  /** Account identity used to scope connector-native mail thread ids. */
  mailboxId?: string
  /** The canonical bytes the sha256 was computed from. When given, the digest is verified. */
  content?: Uint8Array
}

export interface IngestResult {
  inserted: number
  skipped: number
  /** Parser-confirmed page rows stored for new documents or safely backfilled on reparse. */
  pagesStored: number
  /** Documents whose empty stored body was filled from a parser-confirmed reparse. */
  bodiesFilled: number
  uidvalidityChanged: boolean
}

export interface Cursor {
  cursor: string
  uidvalidity?: string
}

export interface DocumentHeadChange {
  source: string
  sourceRef: string
  sha256: string | null
}

// A name is stored once for each of its words, and anyone can write one without end in a mail. Whoever
// reads names back takes fewer and shorter ones than these, or leaves the document alone.
const MAX_NAMES = 500
const MAX_NAME_CHARS = 400

function storeMailMetadata(db: DatabaseSync, doc: IndexedDocument): void {
  if (doc.mailboxId !== undefined) {
    db.prepare(
      "INSERT OR IGNORE INTO mail_message_mailboxes (sha256, mailbox_id) VALUES (?, ?)"
    ).run(doc.sha256, doc.mailboxId.trim().toLowerCase())
  }
  const insertAddress = db.prepare(
    "INSERT OR IGNORE INTO mail_addresses (sha256, role, position, address) VALUES (?, ?, ?, ?)"
  )
  const positions = new Map<MailAddressRole, number>()
  for (const { role, address } of doc.addresses ?? []) {
    const position = positions.get(role) ?? 0
    positions.set(role, position + 1)
    insertAddress.run(doc.sha256, role, position, address)
  }
  if (doc.mailFacts !== undefined) {
    db.prepare(
      "INSERT OR IGNORE INTO mail_message_facts (sha256, list_unsubscribe, auto_submitted, precedence, content_hash, hidden_text) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      doc.sha256,
      doc.mailFacts.listUnsubscribe ? 1 : 0,
      doc.mailFacts.autoSubmitted ?? null,
      doc.mailFacts.precedence ?? null,
      doc.mailFacts.contentHash ?? null,
      doc.mailFacts.hiddenText === undefined
        ? null
        : Number(doc.mailFacts.hiddenText)
    )
  }
  const insertSignal = db.prepare(
    "INSERT OR IGNORE INTO mail_message_signals (sha256, kind, detail) VALUES (?, ?, ?)"
  )
  for (const { kind, detail } of doc.mailSignals ?? [])
    insertSignal.run(doc.sha256, kind, detail)
  if (doc.senderVouched !== undefined)
    db.prepare(
      "INSERT OR IGNORE INTO mail_checks (sha256, vouched) VALUES (?, ?)"
    ).run(doc.sha256, doc.senderVouched ? 1 : 0)
}

/**
 * Adds what the headers say to mail stored before its sender was checked, once. A mail that is not
 * stored, or that was checked, is left alone. Run it inside the caller's transaction.
 */
export function checkStoredMail(
  db: DatabaseSync,
  documents: readonly IndexedDocument[]
): void {
  const unchecked = db.prepare(
    `SELECT 1 FROM documents d WHERE d.sha256 = ? AND d.mime = 'message/rfc822'
     AND NOT EXISTS (SELECT 1 FROM mail_checks c WHERE c.sha256 = d.sha256)`
  )
  for (const doc of documents)
    if (unchecked.get(doc.sha256) !== undefined) storeMailMetadata(db, doc)
}

export function getCursor(
  db: DatabaseSync,
  connector: string,
  stream: string
): Cursor | null {
  const row = db
    .prepare(
      "SELECT cursor, uidvalidity FROM cursors WHERE connector = ? AND stream = ?"
    )
    .get(connector, stream)
  if (row === undefined) return null
  const uidvalidity = row["uidvalidity"]
  return {
    cursor: String(row["cursor"]),
    ...(typeof uidvalidity === "string" ? { uidvalidity } : {}),
  }
}

/** Stores the pages with their `[start, end)` in `body` where the page text is found there. */
function insertPages(
  db: DatabaseSync,
  sha256: string,
  body: string,
  pages: readonly PageText[]
): void {
  const offsets = pageOffsetsInBody(body, pages)
  const insertPage = db.prepare(
    "INSERT INTO document_pages (sha256, page, text, start_offset, end_offset) VALUES (?, ?, ?, ?, ?)"
  )
  for (const page of pages) {
    const range = offsets.get(page.page)
    insertPage.run(
      sha256,
      page.page,
      page.text,
      range?.start ?? null,
      range?.end ?? null
    )
  }
}

/**
 * A parser-confirmed reparse of a document already stored. A stored body that is empty (a PDF
 * indexed before PDF parsing) is filled once from the reparsed body, which makes the text
 * searchable; a non-empty body is never rewritten. Pages are added when none are stored. Pages
 * stored by an earlier reparse have no range, so when the body is filled their ranges are set.
 */
function reparsePages(
  db: DatabaseSync,
  doc: IndexedDocument,
  pages: readonly PageText[]
): { inserted: boolean; pagesStored: number; bodyFilled: boolean } {
  const stored = db
    .prepare("SELECT body FROM document_text WHERE sha256 = ?")
    .get(doc.sha256)
  let body = String(stored?.["body"] ?? "")
  let bodyFilled = false
  if (stored !== undefined && body === "" && doc.body !== "") {
    db.prepare(
      "UPDATE document_text SET body = ? WHERE sha256 = ? AND body = ''"
    ).run(doc.body, doc.sha256)
    body = doc.body
    bodyFilled = true
  }
  const storedPages = db
    .prepare("SELECT page, text FROM document_pages WHERE sha256 = ?")
    .all(doc.sha256)
  if (storedPages.length === 0) {
    insertPages(db, doc.sha256, body, pages)
    return { inserted: false, pagesStored: pages.length, bodyFilled }
  }
  if (bodyFilled) {
    const offsets = pageOffsetsInBody(
      body,
      storedPages.map((row) => ({
        page: Number(row["page"]),
        text: String(row["text"]),
      }))
    )
    const setRange = db.prepare(
      `UPDATE document_pages SET start_offset = ?, end_offset = ?
       WHERE sha256 = ? AND page = ? AND start_offset IS NULL AND end_offset IS NULL`
    )
    for (const { page, start, end } of offsets.values())
      setRange.run(start, end, doc.sha256, page)
  }
  return { inserted: false, pagesStored: 0, bodyFilled }
}

function insertDocument(
  db: DatabaseSync,
  doc: IndexedDocument,
  now: string
): { inserted: boolean; pagesStored: number; bodyFilled: boolean } {
  if (doc.content !== undefined) {
    const digest = createHash("sha256").update(doc.content).digest("hex")
    if (digest !== doc.sha256)
      throw new Error(`sha256 mismatch for ${doc.sourceRef}`)
  }
  const { changes } = db
    .prepare(
      `INSERT OR IGNORE INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at, blob_path)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      doc.sha256,
      doc.source,
      doc.sourceRef,
      doc.mime,
      doc.entityId ?? null,
      now,
      doc.blobPath ?? null
    )
  if (changes === 0) {
    const stored = db
      .prepare(
        "SELECT source, source_ref, mime, entity_id, blob_path FROM documents WHERE sha256 = ?"
      )
      .get(doc.sha256)
    if (
      stored === undefined ||
      stored["source"] !== doc.source ||
      stored["source_ref"] !== doc.sourceRef ||
      stored["mime"] !== doc.mime ||
      (stored["entity_id"] !== (doc.entityId ?? null) &&
        !(stored["entity_id"] === null && doc.entityId !== undefined)) ||
      stored["blob_path"] !== (doc.blobPath ?? null)
    )
      return { inserted: false, pagesStored: 0, bodyFilled: false }
    // A full connector resync can safely fill metadata absent from a legacy row only when the raw
    // bytes were supplied and hashed above. Header facts are immutable after their first insert.
    if (doc.content !== undefined && doc.mime === "message/rfc822")
      storeMailMetadata(db, doc)
    if (doc.pages === undefined || doc.pages.length === 0)
      return { inserted: false, pagesStored: 0, bodyFilled: false }
    return reparsePages(db, doc, doc.pages)
  }
  insertContent(db, doc)
  return {
    inserted: true,
    pagesStored: doc.pages?.length ?? 0,
    bodyFilled: false,
  }
}

/** Stores what a document says, at `place` in the text table when that matters. */
function insertContent(
  db: DatabaseSync,
  doc: IndexedDocument,
  place: number | null = null
): void {
  const h = doc.headers
  db.prepare(
    `INSERT INTO document_text (rowid, sha256, title, body, occurred_at, message_id, in_reply_to, references_json, thread_id, attachment_of)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    place,
    doc.sha256,
    doc.title ?? null,
    doc.body,
    doc.occurredAt ?? null,
    h?.messageId ?? null,
    h?.inReplyTo ?? null,
    h?.references === undefined ? null : JSON.stringify(h.references),
    h?.threadId ?? null,
    h?.attachmentOf ?? null
  )
  insertPages(db, doc.sha256, doc.body, doc.pages ?? [])
  const insertName = db.prepare(
    "INSERT INTO name_keys (sha256, role, name, phonetic_key) VALUES (?, ?, ?, ?)"
  )
  for (const { role, name: whole } of (doc.names ?? []).slice(0, MAX_NAMES)) {
    const name = whole.slice(0, MAX_NAME_CHARS)
    for (const token of tokenize(name)) {
      const key = soundex(token)
      if (key !== null) insertName.run(doc.sha256, role, name, key)
    }
  }
  // Mail that is known only by its headers has another type, and people on it all the same.
  if (doc.mime === "message/rfc822" || doc.addresses !== undefined)
    storeMailMetadata(db, doc)
}

/**
 * Puts the whole mail in place of one that was known by its headers alone, now that it could be
 * read, and stores its attachments. It stays the same document, with its id, its reference and its
 * place, so whatever names it still does. False when no such mail is stored. Run it inside the
 * caller's transaction.
 */
export function fillUnreadMail(
  db: DatabaseSync,
  sha256: string,
  mail: IndexedDocument,
  attachments: readonly IndexedDocument[]
): boolean {
  const stored = db
    .prepare(
      `SELECT rowid AS place, source, source_ref, entity_id, ingested_at, blob_path
       FROM documents WHERE sha256 = ? AND mime = ?`
    )
    .get(sha256, UNREAD_MIME)
  if (stored === undefined) return false
  const sourceRef = String(stored["source_ref"])
  const entityId = stored["entity_id"]
  // It is the text that comes last now, so whoever goes through the new ones comes past it.
  const place = Number(
    db.prepare("SELECT max(rowid) + 1 AS place FROM document_text").get()?.[
      "place"
    ]
  )
  const listed = db
    .prepare(
      `SELECT key, COALESCE(changed_at, seq) AS changed FROM item_changes
       WHERE area = 'email' AND key = (SELECT sha256 FROM documents
         WHERE source_ref = ? AND source = ? ORDER BY rowid LIMIT 1)`
    )
    .get(sourceRef, stored["source"] ?? null)
  for (const table of [
    "document_text",
    "name_keys",
    "mail_addresses",
    "mail_message_facts",
    "mail_message_signals",
    "mail_checks",
  ])
    db.prepare(`DELETE FROM ${table} WHERE sha256 = ?`).run(sha256)
  // What a model made of the headers says nothing about the mail.
  db.prepare(
    "DELETE FROM access_items WHERE item IN (SELECT item FROM access_sources WHERE sha256 = ?)"
  ).run(sha256)
  // Everything else that names the document is checked when the transaction commits.
  db.exec("PRAGMA defer_foreign_keys = ON")
  db.prepare("DELETE FROM documents WHERE sha256 = ?").run(sha256)
  db.prepare(
    `INSERT INTO documents (rowid, sha256, source, source_ref, mime, entity_id, ingested_at, blob_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    stored["place"] ?? null,
    sha256,
    stored["source"] ?? null,
    sourceRef,
    mail.mime,
    entityId ?? null,
    stored["ingested_at"] ?? null,
    stored["blob_path"] ?? null
  )
  insertContent(db, { ...mail, sha256 }, place)
  // The mail is listed once more, for whoever was given it without its text. It is no newer for it.
  if (listed !== undefined)
    db.prepare(
      "UPDATE item_changes SET changed_at = ? WHERE area = 'email' AND key = ?"
    ).run(listed["changed"] ?? null, listed["key"] ?? null)
  const now = new Date().toISOString()
  for (const attachment of attachments)
    insertDocument(
      db,
      {
        ...attachment,
        // Under what the mail is stored as, also when its headers alone did not give its own name.
        sourceRef: `${sourceRef}${attachment.sourceRef.slice(mail.sourceRef.length)}`,
        headers: { ...attachment.headers, attachmentOf: sourceRef },
        ...(typeof entityId === "string" ? { entityId } : {}),
      },
      now
    )
  return true
}

/**
 * Store a batch and advance the cursor in one transaction. Documents are immutable: a repeat sha256 is
 * counted in `skipped`. If the stored uidvalidity differs from the given one, nothing is written and the
 * caller must do the full resync.
 */
export function ingestBatch(
  db: DatabaseSync,
  args: {
    connector: string
    stream: string
    documents: IndexedDocument[]
    heads?: DocumentHeadChange[]
    nextCursor: string
    uidvalidity?: string
    /**
     * Runs inside the batch's transaction after the documents, heads and cursor are written, so a
     * connector's own rows commit or roll back with the page.
     */
    beforeCommit?: () => void
  }
): IngestResult {
  const stored = getCursor(db, args.connector, args.stream)
  if (
    stored?.uidvalidity !== undefined &&
    args.uidvalidity !== undefined &&
    stored.uidvalidity !== args.uidvalidity
  ) {
    return {
      inserted: 0,
      skipped: 0,
      pagesStored: 0,
      bodiesFilled: 0,
      uidvalidityChanged: true,
    }
  }
  const now = new Date().toISOString()
  let inserted = 0
  let skipped = 0
  let pagesStored = 0
  let bodiesFilled = 0
  db.exec("BEGIN")
  try {
    for (const doc of args.documents) {
      const result = insertDocument(db, doc, now)
      if (result.inserted) inserted++
      else skipped++
      pagesStored += result.pagesStored
      if (result.bodyFilled) bodiesFilled++
    }
    const setHead = db.prepare(
      `INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (source, source_ref) DO UPDATE SET
         sha256 = excluded.sha256, updated_at = excluded.updated_at`
    )
    for (const head of args.heads ?? [])
      setHead.run(head.source, head.sourceRef, head.sha256, now)
    db.prepare(
      `INSERT INTO cursors (connector, stream, cursor, uidvalidity, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (connector, stream) DO UPDATE SET
         cursor = excluded.cursor, uidvalidity = excluded.uidvalidity, updated_at = excluded.updated_at`
    ).run(
      args.connector,
      args.stream,
      args.nextCursor,
      args.uidvalidity ?? null,
      now
    )
    args.beforeCommit?.()
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  return {
    inserted,
    skipped,
    pagesStored,
    bodiesFilled,
    uidvalidityChanged: false,
  }
}
