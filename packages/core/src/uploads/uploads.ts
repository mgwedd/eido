import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { CoreApiUploadResult } from "@eido/schemas"
import { documentSummaryFor } from "../api/documents-route"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { textMimeForFilename } from "../parsers/index"
import type { OffsetEntry, Parser, ParseSuccess } from "../parsers/index"

// Files the owner uploads (#1302). An upload is a local index write: the gate is not involved
// and nothing leaves the Mac. The original is stored, parsed in the sandbox, and indexed as a
// document of source `upload` whose head is its own hash, so removal can hide it (head NULL)
// while its bytes and text stay.

export const UPLOAD_SOURCE = "upload"
/** The ingest cursor's stream for uploads; its cursor is the last committed upload's id. */
const UPLOAD_STREAM = "uploads"
/** Largest upload core reads, in bytes. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
/** The most uploads `GET /uploads` returns (the list schema's limit). */
export const UPLOAD_LIST_LIMIT = 100
const MAX_FILENAME = 255

/** Binary formats an upload may carry, by extension; text formats come from the parser's own map. */
const BINARY_EXTENSIONS: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  eml: "message/rfc822",
  mbox: "application/mbox",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

/** The type a file name's extension declares, or null when uploads do not take that format. */
export function uploadMimeForFilename(name: string): string | null {
  const text = textMimeForFilename(name)
  if (text !== null) return text
  const dot = name.lastIndexOf(".")
  if (dot === -1) return null
  return BINARY_EXTENSIONS[name.slice(dot + 1).toLowerCase()] ?? null
}

/**
 * The file name as display text: the last path segment, without control, format or line
 * separator characters, with runs of whitespace made one space. Null when nothing displayable is
 * left or it is longer than 255 characters. The name is never used as a path.
 */
export function sanitizeFilename(raw: string): string | null {
  const last = raw.split(/[/\\]/).at(-1) ?? ""
  const clean = last
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
  if (clean === "" || clean === "." || clean === "..") return null
  return Array.from(clean).length > MAX_FILENAME ? null : clean
}

export type UploadStatus = "parsed" | "failed" | "duplicate"

export type UploadDeps = {
  /** The data DB the document, its head and the upload row are written to. */
  db: DatabaseSync
  parser: Pick<Parser, "storeOriginal" | "parseDocument">
  /** Runs for a new document once it is committed, so extraction runs as for other sources. */
  onIngested?: (documents: readonly IndexedDocument[]) => void
  now?: () => Date
}

export type UploadInput = {
  bytes: Uint8Array
  /** Already sanitised (`sanitizeFilename`). */
  filename: string
  /** From `uploadMimeForFilename`. */
  mime: string
  entityId: string
}

export type UploadOutcome = {
  id: string
  sha256: string
  status: UploadStatus
}

/** The pages of a paged parse (PDF, OCR), cut from the text at each page's first line. */
function pagesOf(
  result: ParseSuccess
): { page: number; text: string }[] | undefined {
  if (result.pages === null || result.pages === 0) return undefined
  const starts = new Map<number, OffsetEntry>()
  for (const entry of result.offsets) {
    if (entry.page !== undefined && !starts.has(entry.page))
      starts.set(entry.page, entry)
  }
  const pages: { page: number; text: string }[] = []
  for (let page = 1; page <= result.pages; page += 1) {
    const start = starts.get(page)
    if (start === undefined) {
      pages.push({ page, text: "" })
      continue
    }
    const next = result.offsets.find(
      (entry) => entry.page !== undefined && entry.page > page
    )
    const end = next === undefined ? result.text.length : next.offset - 1
    pages.push({ page, text: result.text.slice(start.offset, end) })
  }
  return pages
}

/**
 * Stores, parses and indexes one upload, and records it. A hash already indexed is a
 * `duplicate`: it is not parsed again, and an upload document that was removed comes back. A
 * parse the sandbox refuses is `failed`, with the parser's reason and no document row.
 */
export async function ingestUpload(
  deps: UploadDeps,
  input: UploadInput
): Promise<UploadOutcome> {
  const { db } = deps
  const now = deps.now ?? (() => new Date())
  const id = randomUUID()
  const { sha256, blobPath } = deps.parser.storeOriginal(input.bytes)
  const record = (status: UploadStatus, reason: string | null): void => {
    db.prepare(
      `INSERT INTO uploads (id, sha256, filename, declared_mime, bytes, status, failure_reason,
         entity_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      sha256,
      input.filename,
      input.mime,
      input.bytes.byteLength,
      status,
      reason,
      input.entityId,
      now().toISOString()
    )
  }
  const sourceOf = (): unknown =>
    db.prepare("SELECT source FROM documents WHERE sha256 = ?").get(sha256)?.[
      "source"
    ]
  // Commits the upload row, and for a new document (or a removed upload) the document and head.
  // The hash is checked again here: another upload of the same file may have committed while
  // this one was parsing.
  const commit = (document: IndexedDocument | null): Promise<UploadStatus> =>
    writeQueueFor(db).run((): UploadStatus => {
      const source = sourceOf()
      const status: UploadStatus = source === undefined ? "parsed" : "duplicate"
      if (source !== undefined && source !== UPLOAD_SOURCE) {
        record(status, null)
        return status
      }
      ingestBatch(db, {
        connector: UPLOAD_SOURCE,
        stream: UPLOAD_STREAM,
        documents: source === undefined && document !== null ? [document] : [],
        heads: [{ source: UPLOAD_SOURCE, sourceRef: sha256, sha256 }],
        nextCursor: id,
        beforeCommit: () => record(status, null),
      })
      return status
    })
  if (sourceOf() !== undefined)
    return { id, sha256, status: await commit(null) }
  const parsed = await deps.parser.parseDocument({
    blobSha256: sha256,
    mime: input.mime,
  })
  if (!parsed.ok) {
    await writeQueueFor(db).run(() => record("failed", parsed.reason))
    return { id, sha256, status: "failed" }
  }
  const pages = pagesOf(parsed)
  const document: IndexedDocument = {
    sha256,
    source: UPLOAD_SOURCE,
    sourceRef: sha256,
    mime: input.mime,
    entityId: input.entityId,
    blobPath,
    title: input.filename,
    body: parsed.text,
    ...(pages === undefined ? {} : { pages }),
  }
  const status = await commit(document)
  if (status === "parsed") deps.onIngested?.([document])
  return { id, sha256, status }
}

/** The API's two failure reasons: a missing OCR engine is named, every other refusal is unreadable. */
function failureReason(
  reason: string
): Extract<CoreApiUploadResult, { state: "failed" }>["reason"] {
  return reason === "ocr_unavailable" ? "ocr_unavailable" : "unreadable"
}

type UploadRow = {
  sha256: string
  filename: string
  declared_mime: string
  status: string
  failure_reason: string | null
  entity_id: string
}

function readRow(row: Record<string, unknown>): UploadRow {
  return {
    sha256: String(row["sha256"]),
    filename: String(row["filename"]),
    declared_mime: String(row["declared_mime"]),
    entity_id: String(row["entity_id"]),
    status: String(row["status"]),
    failure_reason:
      typeof row["failure_reason"] === "string" ? row["failure_reason"] : null,
  }
}

function resultOf(
  db: DatabaseSync,
  row: UploadRow
): CoreApiUploadResult | null {
  const base = {
    sha256: row.sha256,
    name: row.filename,
    mime: row.declared_mime,
  }
  if (row.status === "failed") {
    return {
      ...base,
      state: "failed",
      reason: failureReason(row.failure_reason ?? ""),
      document: null,
    }
  }
  const document = documentSummaryFor(db, row.sha256, row.entity_id)
  if (document === null) return null
  return { ...base, state: "indexed", reason: null, document }
}

const ROW_COLUMNS =
  "u.sha256, u.filename, u.declared_mime, u.status, u.failure_reason, u.entity_id"

/** One upload's result by id, or null when there is no such upload or its document is gone. */
export function uploadResult(
  db: DatabaseSync,
  id: string
): CoreApiUploadResult | null {
  const row = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM uploads u WHERE u.id = ?`)
    .get(id)
  return row === undefined ? null : resultOf(db, readRow(row))
}

/**
 * The latest uploads, newest first: failed ones, and indexed ones whose document is still live
 * (a removed upload is left out).
 */
export function listUploads(db: DatabaseSync): CoreApiUploadResult[] {
  const rows = db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM uploads u
       LEFT JOIN documents d ON d.sha256 = u.sha256
       WHERE u.status = 'failed' OR (d.sha256 IS NOT NULL AND ${LIVE_DOCUMENT_PREDICATE})
       ORDER BY u.created_at DESC, u.rowid DESC
       LIMIT ?`
    )
    .all(UPLOAD_LIST_LIMIT)
  const results: CoreApiUploadResult[] = []
  for (const row of rows) {
    const result = resultOf(db, readRow(row))
    if (result !== null) results.push(result)
  }
  return results
}

/**
 * Hides an uploaded document: its head becomes NULL, so search, Ask and the Documents list stop
 * seeing it. Its bytes and indexed text stay (documents are immutable); uploading the same file
 * again brings it back. False when no upload document has this hash.
 */
export async function removeUpload(
  db: DatabaseSync,
  sha256: string,
  now: () => Date = () => new Date()
): Promise<boolean> {
  return writeQueueFor(db).run(() => {
    const document = db
      .prepare("SELECT 1 FROM documents WHERE sha256 = ? AND source = ?")
      .get(sha256, UPLOAD_SOURCE)
    if (document === undefined) return false
    db.prepare(
      `INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES (?, ?, NULL, ?)
       ON CONFLICT (source, source_ref) DO UPDATE SET sha256 = NULL, updated_at = excluded.updated_at`
    ).run(UPLOAD_SOURCE, sha256, now().toISOString())
    return true
  })
}
