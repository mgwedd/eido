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

/** One ranked document, without its text. */
export interface RankedHit {
  sha256: string
  source: string
  sourceRef: string
  /** Source reference of the parent message when this hit is an attachment. */
  parentSourceRef?: string
  title?: string
  occurredAt?: string
  score: number
}

export interface SearchHit extends RankedHit {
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
  /** What every document has to match, or null when `where` says it all. */
  match: string | null
  /** With `match` null: the words that rank the documents, which not all of them hold. */
  ranks: string | null
  hitTerms: Set<string>
}

/** SQL condition on `t.sha256`: a live member of the collection bound to the one parameter. */
export const COLLECTION_MEMBER_CONDITION = `t.sha256 IN (
  SELECT m.sha256 FROM collection_members m WHERE m.collection_id = ? AND m.removed_at IS NULL)`

const quote = (term: string): string => `"${term}"`

/** Sorts after every character a term can hold. */
const LAST = "\u{10FFFF}"

/**
 * The indexed terms one edit from `term`, in the vocabulary's own order. Reading the whole
 * vocabulary makes FTS5 count every term's documents, so this walks its sorted terms instead: at
 * each position it steps through the characters that really follow there and looks up the few
 * spellings they allow.
 */
export function expansions(db: DatabaseSync, term: string): string[] {
  const nextTerm = db.prepare(
    "SELECT term FROM document_vocab WHERE term >= ? ORDER BY term LIMIT 1"
  )
  const chars = [...term]
  const spellings = new Set<string>()
  for (let i = 0; i <= chars.length; i++) {
    const before = chars.slice(0, i).join("")
    const rest = chars.slice(i).join("")
    const [here, after] = [chars[i], chars[i + 1]]
    const left = chars.slice(i + 1).join("")
    if (here !== undefined) spellings.add(before + left)
    if (here !== undefined && after !== undefined)
      spellings.add(before + after + here + chars.slice(i + 2).join(""))
    let from = `${before}\u0001`
    for (;;) {
      const found = nextTerm.get(from)?.["term"]
      if (typeof found !== "string" || !found.startsWith(before)) break
      const [letter = ""] = found.slice(before.length)
      spellings.add(before + letter + rest)
      if (here !== undefined) spellings.add(before + letter + left)
      from = before + letter + LAST
    }
  }
  return [...spellings]
    .filter((s) => s !== term && withinOneEdit(term, s) && hasExactTerm(db, s))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

const IN_SOURCES = "d.source IN (SELECT value FROM json_each(?))"

/** The documents that hold a word, or name someone who sounds like it. */
const HOLDS_OR_SOUNDS = `t.sha256 IN (
  SELECT w.sha256 FROM document_fts JOIN document_text w ON w.rowid = document_fts.rowid
    WHERE document_fts MATCH ?
  UNION ALL SELECT sha256 FROM name_keys WHERE phonetic_key = ?)`

const hasExactTerm = (db: DatabaseSync, term: string): boolean =>
  db
    .prepare("SELECT 1 AS x FROM document_vocab WHERE term = ? LIMIT 1")
    .get(term) !== undefined

const hasName = (db: DatabaseSync, key: string): boolean =>
  db
    .prepare("SELECT 1 AS x FROM name_keys WHERE phonetic_key = ? LIMIT 1")
    .get(key) !== undefined

/**
 * Turn user text into a quoted FTS5 MATCH string plus phonetic name clauses. Never concatenates raw input.
 *
 * A word that no document holds is matched by its sound instead. For a reader of only some
 * `sources` it always counts either way: they are not given every document there, and what they
 * find by sound must not tell them that a document kept from them holds the word.
 */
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
      sources === undefined &&
      key !== null &&
      !hasExactTerm(db, term) &&
      hasName(db, key)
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
    const spelled = `(${variants.map(quote).join(" OR ")})`
    groups.push(spelled)
    if (sources !== undefined) {
      conditions.push(HOLDS_OR_SOUNDS)
      params.push(spelled, key)
    }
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
    match:
      groups.length === 0 || sources !== undefined
        ? null
        : groups.join(" AND "),
    ranks: sources === undefined ? null : groups.join(" OR "),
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

const SCORE = "-bm25(document_fts, 5.0, 1.0)"
const FROM_WITH_MATCH = `FROM document_fts JOIN document_text t ON t.rowid = document_fts.rowid
  JOIN documents d ON d.sha256 = t.sha256
  WHERE document_fts MATCH ? AND ${LIVE_DOCUMENT_PREDICATE}`
const DOCUMENTS = "FROM document_text t JOIN documents d ON d.sha256 = t.sha256"
const FROM_NO_MATCH = `${DOCUMENTS}
  WHERE ${LIVE_DOCUMENT_PREDICATE}`
/** Every document, with a score for the ones that hold a word. */
const RANKED = `WITH ranked AS MATERIALIZED (
  SELECT rowid AS id, ${SCORE} AS score FROM document_fts WHERE document_fts MATCH ?)`
const FROM_RANKED = `${DOCUMENTS} LEFT JOIN ranked r ON r.id = t.rowid
  WHERE ${LIVE_DOCUMENT_PREDICATE}`

/** One query ready to run: its near spellings are worked out once, whatever is then asked of it. */
export interface PreparedSearch {
  /** The best documents, best first: BM25 (title over body), ties by newest then sha256. */
  ranked(limit?: number): RankedHit[]
  /** `ranked`, with the lines around each match. */
  hits(limit?: number): SearchHit[]
  /** Number of documents matching the same filters, with no limit. */
  count(): number
  /**
   * The normalized terms the query matches on, near spellings included: what `hits` marks in its
   * snippets. Terms matched only by a phonetic name key are not included.
   */
  terms: ReadonlySet<string>
}

export function prepareSearch(
  db: DatabaseSync,
  q: SearchQuery
): PreparedSearch {
  const p = plan(db, q)
  if (p === null)
    return {
      ranked: () => [],
      hits: () => [],
      count: () => 0,
      terms: new Set(),
    }

  const rows = (limit: number, body: string): Record<string, unknown>[] => {
    const [first, score, from, words] =
      p.match !== null
        ? ["", SCORE, FROM_WITH_MATCH, [p.match]]
        : p.ranks !== null
          ? [RANKED, "coalesce(r.score, 0)", FROM_RANKED, [p.ranks]]
          : ["", "0", FROM_NO_MATCH, []]
    return db
      .prepare(
        `${first} SELECT t.sha256, d.source, d.source_ref, t.title, t.occurred_at, t.attachment_of${body},
           ${score} AS score ${from}${p.where}
         ORDER BY score DESC, t.occurred_at DESC, t.sha256 LIMIT ?`
      )
      .all(...words, ...p.params, limit)
  }
  return {
    ranked: (limit = DEFAULT_LIMIT) => rows(limit, "").map(toRanked),
    hits: (limit = DEFAULT_LIMIT) =>
      rows(limit, ", t.body").map((r) => ({
        ...toRanked(r),
        snippets: snippets(String(r["body"]), p.hitTerms),
      })),
    count: () => {
      const row =
        p.match === null
          ? db
              .prepare(`SELECT count(*) AS n ${FROM_NO_MATCH}${p.where}`)
              .get(...p.params)
          : db
              .prepare(`SELECT count(*) AS n ${FROM_WITH_MATCH}${p.where}`)
              .get(p.match, ...p.params)
      return Number(row?.["n"] ?? 0)
    },
    terms: p.hitTerms,
  }
}

function toRanked(r: Record<string, unknown>): RankedHit {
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
  }
}

/** Ranked search with snippets: `PreparedSearch.hits` of a query asked once. */
export function search(db: DatabaseSync, q: SearchQuery): SearchHit[] {
  return prepareSearch(db, q).hits(q.limit)
}

/** Number of documents matching the same filters, with no limit. */
export function countMatches(db: DatabaseSync, q: SearchQuery): number {
  return prepareSearch(db, q).count()
}
