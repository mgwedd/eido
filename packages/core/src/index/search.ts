import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { soundex, tokenize, withinOneEdit } from "./text"
import { LIVE_DOCUMENT_PREDICATE } from "./heads"

export interface SearchQuery {
  text: string
  after?: string
  before?: string
  source?: string
  /** Only documents of one of these sources; none of them matches nothing. */
  sources?: readonly string[]
  limit?: number
  fuzzy?: boolean
  /** Only documents that are live members of this collection. An unknown id matches nothing. */
  collectionId?: string
}

export interface SearchHit {
  sha256: string
  source: string
  sourceRef: string
  /** Source reference of the parent message when this hit is an attachment. */
  parentSourceRef?: string
  title?: string
  occurredAt?: string
  score: number
  snippets: {
    fromLine: number
    lines: { n: number; text: string; hit: boolean }[]
  }[]
}

const DEFAULT_LIMIT = 20
const CONTEXT_LINES = 2
const FUZZY_MIN_LENGTH = 4

interface Plan {
  where: string
  params: SQLInputValue[]
  match: string | null
  hitTerms: Set<string>
}

/** SQL condition on `t.sha256`: a live member of the collection bound to the one parameter. */
export const COLLECTION_MEMBER_CONDITION = `t.sha256 IN (
  SELECT m.sha256 FROM collection_members m WHERE m.collection_id = ? AND m.removed_at IS NULL)`

const quote = (term: string): string => `"${term}"`

/** The other words of the index that are one letter off this one. */
export function expansions(db: DatabaseSync, term: string): string[] {
  const rows = db
    .prepare(
      "SELECT term FROM document_vocab WHERE length(term) BETWEEN ? AND ?"
    )
    .all(term.length - 1, term.length + 1)
  return rows
    .map((r) => String(r["term"]))
    .filter((t) => t !== term && withinOneEdit(term, t))
}

const IN_SOURCES = "d.source IN (SELECT value FROM json_each(?))"

// Both ask only the sources that are searched: a word or a name found elsewhere must not change
// how these are matched.
function hasExactTerm(db: DatabaseSync, term: string, sources?: string) {
  const row =
    sources === undefined
      ? db
          .prepare("SELECT 1 AS x FROM document_vocab WHERE term = ? LIMIT 1")
          .get(term)
      : db
          .prepare(`SELECT 1 AS x ${FROM_WITH_MATCH} AND ${IN_SOURCES} LIMIT 1`)
          .get(quote(term), sources)
  return row !== undefined
}

function hasName(db: DatabaseSync, key: string, sources?: string) {
  const row =
    sources === undefined
      ? db
          .prepare(
            "SELECT 1 AS x FROM name_keys WHERE phonetic_key = ? LIMIT 1"
          )
          .get(key)
      : db
          .prepare(
            `SELECT 1 AS x FROM name_keys k JOIN documents d ON d.sha256 = k.sha256
             WHERE k.phonetic_key = ? AND ${LIVE_DOCUMENT_PREDICATE} AND ${IN_SOURCES} LIMIT 1`
          )
          .get(key, sources)
  return row !== undefined
}

/** Turn user text into a quoted FTS5 MATCH string plus phonetic name clauses. Never concatenates raw input. */
function plan(db: DatabaseSync, q: SearchQuery): Plan | null {
  const terms = tokenize(q.text)
  if (terms.length === 0) return null
  const fuzzy = q.fuzzy ?? true
  const groups: string[] = []
  const conditions: string[] = []
  const params: SQLInputValue[] = []
  const hitTerms = new Set<string>()
  const sources =
    q.sources === undefined ? undefined : JSON.stringify(q.sources)
  for (const term of terms) {
    const key = soundex(term)
    if (
      !hasExactTerm(db, term, sources) &&
      key !== null &&
      hasName(db, key, sources)
    ) {
      conditions.push(
        "t.sha256 IN (SELECT sha256 FROM name_keys WHERE phonetic_key = ?)"
      )
      params.push(key)
      continue
    }
    const variants = [term]
    if (fuzzy && term.length >= FUZZY_MIN_LENGTH)
      variants.push(...expansions(db, term))
    for (const v of variants) hitTerms.add(v)
    groups.push(`(${variants.map(quote).join(" OR ")})`)
  }
  if (q.after !== undefined) {
    conditions.push("t.occurred_at >= ?")
    params.push(q.after)
  }
  if (q.before !== undefined) {
    conditions.push("t.occurred_at < ?")
    params.push(q.before)
  }
  if (q.source !== undefined) {
    conditions.push("d.source = ?")
    params.push(q.source)
  }
  if (sources !== undefined) {
    conditions.push(IN_SOURCES)
    params.push(sources)
  }
  if (q.collectionId !== undefined) {
    conditions.push(COLLECTION_MEMBER_CONDITION)
    params.push(q.collectionId)
  }
  return {
    where: conditions.map((c) => ` AND ${c}`).join(""),
    params,
    match: groups.length === 0 ? null : groups.join(" AND "),
    hitTerms,
  }
}

function snippets(body: string, hitTerms: Set<string>): SearchHit["snippets"] {
  const lines = body.split("\n")
  const windows: { start: number; end: number }[] = []
  lines.forEach((text, i) => {
    if (!tokenize(text).some((t) => hitTerms.has(t))) return
    const start = Math.max(0, i - CONTEXT_LINES)
    const end = Math.min(lines.length - 1, i + CONTEXT_LINES)
    const last = windows[windows.length - 1]
    if (last !== undefined && start <= last.end) last.end = end
    else windows.push({ start, end })
  })
  return windows.map(({ start, end }) => ({
    fromLine: start + 1,
    lines: lines.slice(start, end + 1).map((text, k) => ({
      n: start + k + 1,
      text,
      hit: tokenize(text).some((t) => hitTerms.has(t)),
    })),
  }))
}

const FROM_WITH_MATCH = `FROM document_fts JOIN document_text t ON t.rowid = document_fts.rowid
  JOIN documents d ON d.sha256 = t.sha256
  WHERE document_fts MATCH ? AND ${LIVE_DOCUMENT_PREDICATE}`
const FROM_NO_MATCH = `FROM document_text t JOIN documents d ON d.sha256 = t.sha256
  WHERE ${LIVE_DOCUMENT_PREDICATE}`

/** Ranked search: BM25 (title weighted over body), ties by newest then sha256. */
export function search(db: DatabaseSync, q: SearchQuery): SearchHit[] {
  const p = plan(db, q)
  if (p === null) return []
  const limit = q.limit ?? DEFAULT_LIMIT
  const select = `SELECT t.sha256, d.source, d.source_ref, t.title, t.occurred_at, t.body, t.attachment_of,`
  const sql =
    p.match === null
      ? `${select} 0 AS score ${FROM_NO_MATCH}${p.where} ORDER BY t.occurred_at DESC, t.sha256 LIMIT ?`
      : `${select} -bm25(document_fts, 5.0, 1.0) AS score ${FROM_WITH_MATCH}${p.where}
         ORDER BY score DESC, t.occurred_at DESC, t.sha256 LIMIT ?`
  const params =
    p.match === null ? [...p.params, limit] : [p.match, ...p.params, limit]
  return db
    .prepare(sql)
    .all(...params)
    .map((r) => {
      const title = r["title"]
      const occurredAt = r["occurred_at"]
      const parentSourceRef = r["attachment_of"]
      return {
        sha256: String(r["sha256"]),
        source: String(r["source"]),
        sourceRef: String(r["source_ref"]),
        ...(typeof parentSourceRef === "string" ? { parentSourceRef } : {}),
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof occurredAt === "string" ? { occurredAt } : {}),
        score: Number(r["score"]),
        snippets: snippets(String(r["body"]), p.hitTerms),
      }
    })
}

/** Number of documents matching the same filters, with no limit. */
export function countMatches(db: DatabaseSync, q: SearchQuery): number {
  const p = plan(db, q)
  if (p === null) return 0
  const sql =
    p.match === null
      ? `SELECT count(*) AS n ${FROM_NO_MATCH}${p.where}`
      : `SELECT count(*) AS n ${FROM_WITH_MATCH}${p.where}`
  const params = p.match === null ? p.params : [p.match, ...p.params]
  return Number(db.prepare(sql).get(...params)?.["n"] ?? 0)
}

/**
 * The normalized terms a query matches on, fuzzy variants included: what `search` marks as hits
 * in its snippets. Terms matched only by a phonetic name key are not included.
 */
export function matchTerms(db: DatabaseSync, q: SearchQuery): Set<string> {
  return plan(db, q)?.hitTerms ?? new Set()
}
