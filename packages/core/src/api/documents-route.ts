import { readFileSync, statSync } from "node:fs"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import type {
  CoreApiDocumentField,
  CoreApiDocumentType,
  CoreApiDocumentList,
  CoreApiDocumentSummary,
  CoreApiDocumentView,
  ExtractedFields,
} from "@eido/schemas"
import {
  validateCoreApiDocumentTypeRequest,
  validateExtractedFields,
} from "@eido/schemas"
import { documentName } from "../access/passwords"
import { writeQueueFor } from "../db/write-queue"
import { DEFAULT_CONFIDENCE_THRESHOLD } from "../extraction/pipeline"
import { setDocumentType } from "../index/document-type"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { COLLECTION_MEMBER_CONDITION } from "../index/search"
import { tokenize } from "../index/text"

export interface DocumentsDeps {
  /** The data DB holding documents, their text and the extraction ledger. */
  db: DatabaseSync
  /** Confidence a field needs to count as verified without a confirmation. */
  threshold?: number
  /** Access auditor to record document openings (#322). */
  accessAudit?: {
    recordDocumentOpen: (input: { documentSha256: string }) => Promise<unknown>
  }
}

type FieldError = { field: string; message: string }

export type DocumentsResult =
  | { ok: true; body: CoreApiDocumentList | CoreApiDocumentView }
  | {
      ok: false
      code: "invalid" | "bad_request" | "not_found" | "method_not_allowed"
      message: string
      fields?: FieldError[]
    }

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200

const LIST_PATH = "/documents"
const VIEW_PATH = /^\/documents\/([^/]+)$/
/** `PUT /documents/:sha256/type`: the owner sets a document's type. */
export const DOCUMENT_TYPE_PATH = /^\/documents\/([^/]+)\/type$/
/** `GET /documents/:sha256/blob`: download of the original document blob. */
export const DOCUMENT_BLOB_PATH = /^\/documents\/([0-9a-f]{64})\/blob$/
const SHA256 = /^[0-9a-f]{64}$/
const DIGITS = /^\d+$/

const FIELD_NAMES = [
  "action",
  "party",
  "reference_number",
  "amount",
  "due_date",
] as const

const SUMMARY_COLUMNS = `d.sha256, t.title, d.source, d.source_ref, d.mime, d.ingested_at,
  dt.type AS doc_type, dt.source AS doc_type_source,
  t.occurred_at, e.id AS entity_id, e.kind AS entity_kind, e.name AS entity_name,
  e.tag AS entity_tag`

const SUMMARY_FROM = `FROM documents d
  JOIN document_text t ON t.sha256 = d.sha256
  JOIN entities e ON e.id = d.entity_id
  LEFT JOIN document_types dt ON dt.sha256 = d.sha256`

/** As SUMMARY_FROM, but a document stored before entities were required is shown under a fallback. */
const SUMMARY_FROM_WITH_FALLBACK = `FROM documents d
  JOIN document_text t ON t.sha256 = d.sha256
  JOIN entities e ON e.id = COALESCE(d.entity_id, ?)
  LEFT JOIN document_types dt ON dt.sha256 = d.sha256`

/**
 * Serves `GET /documents` (list, filters incl. `collection`, text search) and `GET /documents/:sha256` (viewer).
 * Returns null when the path is not a documents route.
 */
export function documentsRoute(
  method: string,
  path: string,
  params: URLSearchParams,
  deps: DocumentsDeps
): DocumentsResult | null {
  const view = VIEW_PATH.exec(path)
  if (path !== LIST_PATH && view === null) return null
  if (method !== "GET") {
    return {
      ok: false,
      code: "method_not_allowed",
      message: "method not allowed",
    }
  }
  if (view === null) {
    return listDocuments(
      deps.db,
      params,
      deps.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD
    )
  }
  return viewDocument(
    deps.db,
    view[1] ?? "",
    params,
    deps.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD
  )
}

/** A query parameter with surrounding whitespace removed; empty means absent. */
function param(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name)?.trim()
  return value === undefined || value === "" ? undefined : value
}

function readCount(
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
  fallback: number,
  errors: FieldError[]
): number {
  const raw = param(params, name)
  if (raw === undefined) return fallback
  const value = DIGITS.test(raw) ? Number(raw) : NaN
  if (!(value >= min && value <= max)) {
    errors.push({
      field: name,
      message: `must be an integer from ${min} to ${max}`,
    })
  }
  return value
}

function listDocuments(
  db: DatabaseSync,
  params: URLSearchParams,
  threshold: number
): DocumentsResult {
  const errors: FieldError[] = []
  const limit = readCount(params, "limit", 1, MAX_LIMIT, DEFAULT_LIMIT, errors)
  const offset = readCount(
    params,
    "offset",
    0,
    Number.MAX_SAFE_INTEGER,
    0,
    errors
  )
  const ids = param(params, "ids")?.split(",")
  if (ids?.some((id) => !SHA256.test(id))) {
    errors.push({
      field: "ids",
      message: "must be comma-separated sha256 hashes",
    })
  } else if (ids && ids.length > MAX_LIMIT) {
    errors.push({
      field: "ids",
      message: `must name at most ${String(MAX_LIMIT)} documents`,
    })
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: "invalid",
      message: "invalid input",
      fields: errors,
    }
  }

  const conditions = [LIVE_DOCUMENT_PREDICATE]
  const values: SQLInputValue[] = []
  if (ids) {
    conditions.push(`d.sha256 IN (${ids.map(() => "?").join(", ")})`)
    values.push(...ids)
  }
  for (const [name, column] of [
    ["entity", "d.entity_id"],
    ["type", "dt.type"],
    ["source", "d.source"],
  ] as const) {
    const value = param(params, name)
    if (value === undefined) continue
    conditions.push(`${column} = ?`)
    values.push(value)
  }

  // Only the live members of one collection; a removed document is not listed.
  const collection = param(params, "collection")
  if (collection !== undefined) {
    conditions.push(COLLECTION_MEMBER_CONDITION)
    values.push(collection)
  }

  const q = param(params, "q")
  let from = SUMMARY_FROM
  let order = "d.ingested_at DESC, d.sha256"
  if (q !== undefined) {
    const terms = tokenize(q)
    // Text with no searchable terms (only punctuation) matches nothing.
    if (terms.length === 0) return { ok: true, body: emptyList() }
    from += " JOIN document_fts ON document_fts.rowid = t.rowid"
    // Terms are letters and digits only, so quoting each one is a safe FTS5 phrase.
    conditions.push("document_fts MATCH ?")
    values.push(terms.map((term) => `"${term}"`).join(" AND "))
    order = `bm25(document_fts, 5.0, 1.0), ${order}`
  }

  const rows = db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} ${from}
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${order}
       LIMIT ? OFFSET ?`
    )
    .all(...values, limit + 1, offset)
  const more = rows.length > limit
  const body: CoreApiDocumentList = {
    documents: rows.slice(0, limit).map((r) => summary(db, r, threshold)),
    nextOffset: more ? offset + limit : null,
  }
  return { ok: true, body }
}

function emptyList(): CoreApiDocumentList {
  return { documents: [], nextOffset: null }
}

function text(row: Record<string, unknown>, column: string): string {
  const value = row[column]
  if (typeof value !== "string") {
    throw new Error(`stored ${column} is not text`)
  }
  return value
}

function nullableText(
  row: Record<string, unknown>,
  column: string
): string | null {
  return row[column] === null ? null : text(row, column)
}

function entityKind(value: string): CoreApiDocumentSummary["entity"]["kind"] {
  if (value === "personal" || value === "property" || value === "company") {
    return value
  }
  throw new Error("stored entity kind is unknown")
}

function typeSource(
  value: string | null
): CoreApiDocumentSummary["typeSource"] {
  if (value === null || value === "model" || value === "user") return value
  throw new Error("stored document type source is unknown")
}

function keyFactsFor(
  db: DatabaseSync,
  sha256: string,
  threshold: number
): CoreApiDocumentSummary["keyFacts"] {
  // Check unconfirmed extractions first
  const unconfirmedRows = db
    .prepare(
      `SELECT id, fields_json FROM extractions
       WHERE doc_id = ? AND status = 'extracted' AND confirmed_at IS NULL
       ORDER BY id`
    )
    .all(sha256) as Array<{ id: number; fields_json: string }>

  let unconfirmedCount = 0
  let unconfirmedExtractionId: number | null = null

  const confQuery = db.prepare(
    "SELECT field, confidence FROM extraction_field_confidence WHERE extraction_id = ?"
  )

  for (const ext of unconfirmedRows) {
    let fields: Record<string, unknown>
    try {
      fields = JSON.parse(ext.fields_json) as Record<string, unknown>
    } catch {
      continue
    }
    const confRows = confQuery.all(ext.id) as Array<{
      field: string
      confidence: number
    }>
    const confMap = new Map(confRows.map((r) => [r.field, r.confidence]))

    for (const [fName, fVal] of Object.entries(fields)) {
      if (typeof fVal !== "object" || fVal === null) continue
      const fieldEntry = fVal as { status?: string; confirmed_at?: string }
      const conf = confMap.get(fName) ?? 0
      const isFlagged = fieldEntry.status === "parse_failed" || conf < threshold
      if (isFlagged && !fieldEntry.confirmed_at) {
        unconfirmedCount++
        if (unconfirmedExtractionId === null) {
          unconfirmedExtractionId = ext.id
        }
      }
    }
  }

  if (unconfirmedCount > 0) {
    let href: string = "/?open=waiting"
    try {
      const eventRow = db
        .prepare(
          "SELECT intent_id FROM events WHERE ref = ? AND intent_id IS NOT NULL LIMIT 1"
        )
        .get(`ext:${unconfirmedExtractionId}`) as
        { intent_id?: string } | undefined
      if (eventRow?.intent_id) {
        href = `/?open=waiting&intent=${encodeURIComponent(eventRow.intent_id)}`
      }
    } catch {
      // events table might not exist
    }
    const factText =
      unconfirmedCount === 1
        ? "1 field to confirm"
        : `${unconfirmedCount} fields to confirm`
    return [{ text: factText, href, isConfirm: true }]
  }

  // Look at the latest extracted fields
  const latestExt = db
    .prepare(
      `SELECT fields_json FROM extractions
       WHERE doc_id = ? AND status = 'extracted'
       ORDER BY id DESC LIMIT 1`
    )
    .get(sha256) as { fields_json: string } | undefined

  if (latestExt) {
    let fields: Record<string, unknown>
    try {
      fields = JSON.parse(latestExt.fields_json) as Record<string, unknown>
    } catch {
      return []
    }
    const amountField = fields["amount"] as
      { value?: unknown; raw?: string } | undefined
    const dueDateField = fields["due_date"] as
      { status?: string; value?: unknown; raw?: string } | undefined
    const actionField = fields["action"] as { raw?: string } | undefined

    let formattedAmount: string | null = null
    if (amountField) {
      if (
        amountField.value &&
        typeof amountField.value === "object" &&
        "amount_minor" in amountField.value &&
        "currency" in amountField.value
      ) {
        const val = amountField.value as {
          amount_minor: number
          currency: string
        }
        try {
          formattedAmount = new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: val.currency,
          }).format(val.amount_minor / 100)
        } catch {
          formattedAmount = `${val.currency} ${(val.amount_minor / 100).toFixed(2)}`
        }
      } else if (typeof amountField.raw === "string") {
        formattedAmount = amountField.raw
      }
    }

    let formattedDueDate: string | null = null
    if (dueDateField) {
      const dateVal =
        dueDateField.status === "parsed" &&
        typeof dueDateField.value === "string"
          ? dueDateField.value
          : typeof dueDateField.raw === "string"
            ? dueDateField.raw
            : null
      if (dateVal) {
        try {
          const d = new Date(
            dateVal.includes("T") ? dateVal : `${dateVal}T00:00:00Z`
          )
          if (!Number.isNaN(d.getTime())) {
            formattedDueDate = new Intl.DateTimeFormat("en-US", {
              month: "short",
              day: "numeric",
              timeZone: "UTC",
            }).format(d)
          } else {
            formattedDueDate = dateVal
          }
        } catch {
          formattedDueDate = dateVal
        }
      }
    }

    if (formattedDueDate && formattedAmount) {
      return [
        {
          text: `Due ${formattedDueDate} · ${formattedAmount}`,
          href: null,
          isConfirm: false,
        },
      ]
    }
    if (formattedAmount) {
      return [
        { text: `Total ${formattedAmount}`, href: null, isConfirm: false },
      ]
    }
    if (formattedDueDate) {
      return [{ text: `Due ${formattedDueDate}`, href: null, isConfirm: false }]
    }
    if (
      actionField &&
      typeof actionField.raw === "string" &&
      actionField.raw.trim().length > 0
    ) {
      return [{ text: actionField.raw.trim(), href: null, isConfirm: false }]
    }
  }

  // Fallback: check obligations table
  const obl = db
    .prepare(
      "SELECT action, due_at FROM obligations WHERE doc_id = ? ORDER BY id DESC LIMIT 1"
    )
    .get(sha256) as { action?: string; due_at?: string | null } | undefined

  if (obl) {
    if (obl.due_at) {
      try {
        const d = new Date(`${obl.due_at}T00:00:00Z`)
        const formatted = new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(d)
        return [{ text: `Due ${formatted}`, href: null, isConfirm: false }]
      } catch {
        return [{ text: `Due ${obl.due_at}`, href: null, isConfirm: false }]
      }
    }
    if (obl.action) {
      return [{ text: obl.action, href: null, isConfirm: false }]
    }
  }

  return []
}

function summary(
  db: DatabaseSync,
  row: Record<string, unknown>,
  threshold: number = DEFAULT_CONFIDENCE_THRESHOLD
): CoreApiDocumentSummary {
  const sha = text(row, "sha256")
  return {
    sha256: sha,
    name: documentName(db, sha, nullableText(row, "title")),
    source: text(row, "source"),
    sourceRef: text(row, "source_ref"),
    mime: text(row, "mime"),
    type: nullableText(row, "doc_type"),
    typeSource: typeSource(nullableText(row, "doc_type_source")),
    entity: {
      id: text(row, "entity_id"),
      kind: entityKind(text(row, "entity_kind")),
      name: text(row, "entity_name"),
      tag: text(row, "entity_tag"),
    },
    ingestedAt: text(row, "ingested_at"),
    occurredAt: nullableText(row, "occurred_at"),
    keyFacts: keyFactsFor(db, sha, threshold),
  }
}

/** One document's list summary by hash, or null when no document with an entity has it. */
export function documentSummaryFor(
  db: DatabaseSync,
  sha256: string,
  fallbackEntityId: string
): CoreApiDocumentSummary | null {
  const row = db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_FROM_WITH_FALLBACK} WHERE d.sha256 = ?`
    )
    .get(fallbackEntityId, sha256)
  return row === undefined ? null : summary(db, row)
}

type Line = CoreApiDocumentView["lines"][number]

function splitLines(body: string): Line[] {
  const lines: Line[] = []
  let start = 0
  body.split("\n").forEach((lineText, i) => {
    lines.push({ n: i + 1, start, text: lineText })
    start += lineText.length + 1
  })
  return lines
}

/** The 1-based line holding UTF-16 offset `at`, which must lie within the text. */
function lineOf(lines: readonly Line[], at: number): number {
  let low = 0
  let high = lines.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if ((lines[mid]?.start ?? 0) <= at) low = mid
    else high = mid - 1
  }
  return low + 1
}

function readSpan(
  params: URLSearchParams,
  length: number
): { start: number; end: number } | null | string {
  const rawStart = param(params, "start")
  const rawEnd = param(params, "end")
  if (rawStart === undefined && rawEnd === undefined) return null
  if (rawStart === undefined || rawEnd === undefined) {
    return "start and end must be given together"
  }
  if (!DIGITS.test(rawStart) || !DIGITS.test(rawEnd)) {
    return "start and end must be non-negative integers"
  }
  const start = Number(rawStart)
  const end = Number(rawEnd)
  if (!(start < end && end <= length)) {
    return "span is outside the document text"
  }
  return { start, end }
}

function viewDocument(
  db: DatabaseSync,
  sha256: string,
  params: URLSearchParams,
  threshold: number
): DocumentsResult {
  const notFound: DocumentsResult = {
    ok: false,
    code: "not_found",
    message: "no such document",
  }
  if (!SHA256.test(sha256)) return notFound
  const row = db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS}, t.body ${SUMMARY_FROM} WHERE d.sha256 = ?`
    )
    .get(sha256)
  if (row === undefined) return notFound
  const body = text(row, "body")
  const span = readSpan(params, body.length)
  if (typeof span === "string") {
    return { ok: false, code: "bad_request", message: span }
  }
  const lines = splitLines(body)
  const view: CoreApiDocumentView = {
    document: summary(db, row, threshold),
    lines,
    highlight:
      span === null
        ? null
        : {
            ...span,
            text: body.slice(span.start, span.end),
            fromLine: lineOf(lines, span.start),
            toLine: lineOf(lines, span.end - 1),
          },
    extractions: extractionsFor(db, sha256, body, lines, threshold),
    linked: linkedFor(db, sha256),
  }
  return { ok: true, body: view }
}

function linkedFor(
  db: DatabaseSync,
  sha256: string
): CoreApiDocumentView["linked"] {
  const obligations = (
    db
      .prepare(
        `SELECT DISTINCT o.id, o.action, o.party, o.due_at AS dueAt, o.status
         FROM obligations o
         WHERE o.doc_id = ?
            OR o.id IN (
              SELECT CAST(substr(dst, 5) AS INTEGER) FROM links WHERE src = ('doc:' || ?) AND dst GLOB 'obl:*'
              UNION
              SELECT CAST(substr(src, 5) AS INTEGER) FROM links WHERE dst = ('doc:' || ?) AND src GLOB 'obl:*'
            )
         ORDER BY o.id`
      )
      .all(sha256, sha256, sha256) as Array<Record<string, unknown>>
  ).map((r) => ({
    id: Number(r["id"]),
    action: String(r["action"]),
    party: typeof r["party"] === "string" ? r["party"] : null,
    dueAt: typeof r["dueAt"] === "string" ? r["dueAt"] : null,
    status: String(r["status"]),
  }))

  const documents = (
    db
      .prepare(
        `SELECT DISTINCT d.sha256, t.title AS name, d.source
         FROM documents d
         LEFT JOIN document_text t ON t.sha256 = d.sha256
         WHERE d.sha256 != ? AND (
           d.sha256 IN (
             SELECT substr(dst, 5) FROM links WHERE src = ('doc:' || ?) AND dst GLOB 'doc:*'
             UNION
             SELECT substr(src, 5) FROM links WHERE dst = ('doc:' || ?) AND src GLOB 'doc:*'
           )
         )
         ORDER BY d.ingested_at DESC`
      )
      .all(sha256, sha256, sha256) as Array<Record<string, unknown>>
  ).map((r) => ({
    sha256: String(r["sha256"]),
    name: documentName(db, String(r["sha256"]), nullableText(r, "name")),
    source: String(r["source"]),
  }))

  return { obligations, documents }
}

export type DocumentBlobResult =
  | { ok: true; buffer: Buffer; mime: string }
  | { ok: false; code: "not_found"; message: string }

export function documentBlobRoute(
  db: DatabaseSync,
  sha256: string
): DocumentBlobResult {
  if (!SHA256.test(sha256)) {
    return { ok: false, code: "not_found", message: "no such document" }
  }
  const row = db
    .prepare("SELECT blob_path, mime FROM documents WHERE sha256 = ?")
    .get(sha256)
  if (row === undefined || row["blob_path"] === null) {
    return { ok: false, code: "not_found", message: "blob not found" }
  }
  const blobPath = String(row["blob_path"])
  try {
    const stat = statSync(blobPath)
    if (!stat.isFile()) {
      return { ok: false, code: "not_found", message: "blob file not found" }
    }
    const buffer = readFileSync(blobPath)
    return {
      ok: true,
      buffer,
      mime: row["mime"] ? String(row["mime"]) : "application/octet-stream",
    }
  } catch {
    return { ok: false, code: "not_found", message: "blob file not found" }
  }
}

function storedFields(json: string): ExtractedFields {
  const result = validateExtractedFields(JSON.parse(json))
  if (!result.ok) throw new Error("stored extraction fields are malformed")
  return result.value
}

function extractionsFor(
  db: DatabaseSync,
  sha256: string,
  body: string,
  lines: readonly Line[],
  threshold: number
): CoreApiDocumentView["extractions"] {
  const confidenceOf = db.prepare(
    "SELECT field, confidence FROM extraction_field_confidence WHERE extraction_id = ?"
  )
  return db
    .prepare(
      `SELECT id, fields_json, created_at, confirmed_at FROM extractions
       WHERE doc_id = ? AND status = 'extracted' ORDER BY id`
    )
    .all(sha256)
    .map((row) => {
      const id = Number(row["id"])
      const confirmedAt = nullableText(row, "confirmed_at")
      const confidence = new Map(
        confidenceOf
          .all(id)
          .map((c) => [text(c, "field"), Number(c["confidence"])] as const)
      )
      const fields = storedFields(text(row, "fields_json"))
      const out: CoreApiDocumentField[] = []
      for (const name of FIELD_NAMES) {
        const field = fields[name]
        if (field === undefined) continue
        const score = confidence.get(name)
        if (score === undefined) {
          throw new Error("stored extraction field has no confidence")
        }
        const typed = "status" in field ? field : null
        const quoteMatches =
          field.span.end <= body.length &&
          body.slice(field.span.start, field.span.end) === field.raw
        out.push({
          field: name,
          raw: field.raw,
          value: typed?.value ?? null,
          span: field.span,
          line:
            field.span.start < body.length
              ? lineOf(lines, field.span.start)
              : null,
          confidence: score,
          verified:
            quoteMatches &&
            (typed === null || typed.status === "parsed") &&
            (score >= threshold ||
              confirmedAt !== null ||
              "confirmed_at" in field),
        })
      }
      return {
        id,
        createdAt: text(row, "created_at"),
        confirmedAt,
        fields: out,
      }
    })
}

export type DocumentTypeResult =
  | { ok: true; body: CoreApiDocumentType }
  | {
      ok: false
      code: "bad_request" | "not_found"
      message: string
      fields?: FieldError[]
    }

/**
 * Stores the owner's type for the document a path that matched DOCUMENT_TYPE_PATH names, with
 * source `user` (a later model label never replaces it). The write runs on the connection's
 * write queue. The type is validated before the document is looked up.
 */
export async function setOwnerDocumentType(
  deps: DocumentsDeps,
  match: RegExpExecArray,
  body: unknown
): Promise<DocumentTypeResult> {
  const checked = validateCoreApiDocumentTypeRequest(body)
  if (!checked.ok) {
    return {
      ok: false,
      code: "bad_request",
      message: "invalid input",
      fields: checked.errors.map((issue) => ({
        field: issue.replace(/^\$\.?/, "").split(": ")[0] ?? "",
        message: issue.includes(": ")
          ? issue.slice(issue.indexOf(": ") + 2)
          : issue,
      })),
    }
  }
  const sha256 = match[1] ?? ""
  const { type } = checked.value
  const stored = await writeQueueFor(deps.db).run(() =>
    setDocumentType(deps.db, sha256, { type, source: "user" })
  )
  if (!stored) {
    return { ok: false, code: "not_found", message: "no such document" }
  }
  return { ok: true, body: { sha256, type, typeSource: "user" } }
}
