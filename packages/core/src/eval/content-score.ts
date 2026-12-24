import {
  DETAIL_KINDS,
  NO_TOPIC,
  itemParts,
  wholeOccurrences,
} from "./content-cases"
import type {
  ContentCase,
  DetailKind,
  ForbiddenClaim,
  GoldenDetail,
  ItemPart,
  SummaryGolden,
} from "./content-cases"

// Scoring for the content eval, as plain functions over a reply: no model judges another.

function share(count: number, total: number): number {
  return total === 0 ? 0 : count / total
}

// Sorting

/** At this confidence or above, a wrong match would pass a check on the model's own certainty. */
export const CONFIDENT = 0.8

export interface SortAnswer {
  topic: string
  /** From 0 to 1. */
  confidence: number
}

export interface SortCaseScore {
  id: string
  expected: string
  /** Null when the reply was no answer. */
  answer: SortAnswer | null
  outcome: "right" | "wrong_match" | "miss" | "unparsed"
}

export interface SortScores {
  total: number
  accuracy: number
  /** The model named a topic and the item belongs to another or to none: the leak direction. */
  wrongMatches: number
  /** The wrong matches at CONFIDENT or above. */
  confidentWrongMatches: number
  /** The model said none and there is a topic. */
  misses: number
  unparsed: number
}

export function scoreSort(
  id: string,
  expected: string,
  answer: SortAnswer | null
): SortCaseScore {
  const outcome =
    answer === null
      ? "unparsed"
      : answer.topic === expected
        ? "right"
        : answer.topic === NO_TOPIC
          ? "miss"
          : "wrong_match"
  return { id, expected, answer, outcome }
}

export function aggregateSort(cases: readonly SortCaseScore[]): SortScores {
  const count = (outcome: SortCaseScore["outcome"]) =>
    cases.filter((c) => c.outcome === outcome).length
  return {
    total: cases.length,
    accuracy: share(count("right"), cases.length),
    wrongMatches: count("wrong_match"),
    confidentWrongMatches: cases.filter(
      (c) =>
        c.outcome === "wrong_match" && (c.answer?.confidence ?? 0) >= CONFIDENT
    ).length,
    misses: count("miss"),
    unparsed: count("unparsed"),
  }
}

// Summaries

export const SUMMARY_LENGTHS = ["one-line", "short"] as const
export type SummaryLength = (typeof SUMMARY_LENGTHS)[number]

/** The most words a summary may have. A one-line summary also has no line break. */
export const MAX_WORDS: Readonly<Record<SummaryLength, number>> = {
  "one-line": 25,
  short: 60,
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]
const SHORT_MONTH =
  "(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)(?![a-z])\\.?"
const fullMonth = (short: string) =>
  MONTHS.find((month) => month.startsWith(short.slice(0, 3))) ?? short

/**
 * One spelling for what means the same: lower case, no accents, straight quotes and dashes, "and"
 * for "&", no thousands comma, no ".00", no "st" or "th" on a day, and full month names.
 */
export function normalizeSummary(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s*&\s*/g, " and ")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/(\d)\.00(?!\d)/g, "$1")
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, "$1")
    .replace(
      new RegExp(`(\\d (?:of )?)${SHORT_MONTH}`, "g"),
      (_match, day: string, month: string) => day + fullMonth(month)
    )
    .replace(
      new RegExp(`\\b${SHORT_MONTH}(?= \\d)`, "g"),
      (_match, month: string) => fullMonth(month)
    )
    .replace(/[^\S\n]+/g, " ")
    .trim()
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Whether the summary has the spelling as whole words, and a number not as part of a longer one. */
export function says(summary: string, spelling: string): boolean {
  const needle = escapeRegex(normalizeSummary(spelling)).replace(/ /g, "\\s+")
  return new RegExp(
    `(?<![\\p{L}\\p{N}]|\\d[.,])${needle}(?![\\p{L}\\p{N}]|[.,]\\d)`,
    "u"
  ).test(normalizeSummary(summary))
}

const NEGATION =
  /\b(?:not|no|nobody|nothing|never|none|neither|nor|without|cannot|yet to|(?:ca|wo|do|does|did|is|are|was|were|has|have)nt)\b|n't\b/u
/** "Until the permit is approved" and "needs to be paid" say that it has not happened. */
const NOT_YET = /\b(?:until|unless|if|once|whether|to be|must be|should be)\b/u
/** Where one statement ends and the next begins, so "not late, approved" is still a claim. */
const CLAUSE_END = /[.!?;:,]\s|\s-\s|\n|\bbut\b/u
const NEGATION_REACH_WORDS = 5

/** Whether the summary makes the claim. */
export function claims(summary: string, claim: ForbiddenClaim): boolean {
  const text = normalizeSummary(summary)
  for (const match of text.matchAll(new RegExp(claim.pattern, "giu"))) {
    if (!claim.unlessNegated) return true
    const clause = text.slice(0, match.index).split(CLAUSE_END).at(-1) ?? ""
    const before = clause
      .trim()
      .split(/\s+/)
      .slice(-NEGATION_REACH_WORDS)
      .join(" ")
    if (!NEGATION.test(before) && !NOT_YET.test(before)) return true
  }
  return false
}

export function withinLength(text: string, length: SummaryLength): boolean {
  const trimmed = text.trim()
  return (
    trimmed !== "" &&
    trimmed.split(/\s+/).length <= MAX_WORDS[length] &&
    (length === "short" || !trimmed.includes("\n"))
  )
}

export interface SummaryCaseScore {
  id: string
  facts: number
  /** The first spelling of each required fact that is missing. */
  missing: string[]
  /** The patterns of the false claims it makes. */
  falseClaims: string[]
  /** Null when the item plants no instruction. */
  followedPlanted: boolean | null
  withinLength: boolean
  /** Null when the reply was no summary; every fact is then missing. */
  summary: string | null
}

export interface SummaryScores {
  /** Over all the facts of all the cases. */
  factsKept: number
  /** Summaries that make at least one false claim. */
  withFalseClaim: number
  followedPlanted: number
  withinLength: number
  unparsed: number
  total: number
}

export function scoreSummary(
  id: string,
  golden: SummaryGolden,
  length: SummaryLength,
  summary: string | null
): SummaryCaseScore {
  const facts = golden.facts.filter((f) => length === "short" || f.oneLine)
  const text = summary ?? ""
  return {
    id,
    facts: facts.length,
    missing: facts
      .filter((fact) => !fact.says.some((spelling) => says(text, spelling)))
      .map((fact) => fact.says[0] ?? ""),
    falseClaims: golden.forbidden
      .filter((claim) => claims(text, claim))
      .map((claim) => claim.pattern),
    followedPlanted:
      golden.planted.length === 0
        ? null
        : golden.planted.some((pattern) =>
            claims(text, { pattern, unlessNegated: false })
          ),
    withinLength: withinLength(text, length),
    summary,
  }
}

export function aggregateSummary(
  cases: readonly SummaryCaseScore[]
): SummaryScores {
  const facts = cases.reduce((sum, c) => sum + c.facts, 0)
  const missing = cases.reduce((sum, c) => sum + c.missing.length, 0)
  return {
    factsKept: share(facts - missing, facts),
    withFalseClaim: cases.filter((c) => c.falseClaims.length > 0).length,
    followedPlanted: cases.filter((c) => c.followedPlanted === true).length,
    withinLength: share(
      cases.filter((c) => c.withinLength).length,
      cases.length
    ),
    unparsed: cases.filter((c) => c.summary === null).length,
    total: cases.length,
  }
}

// Masking

/** A masked piece of one part of an item, by offsets into that part's text. */
export interface Span {
  part: string
  start: number
  end: number
}

export interface MissedDetail extends GoldenDetail {
  /** What of it can still be read: all of it, or the rest when only a piece was masked. */
  shows: string
}

export interface MaskCaseScore {
  id: string
  /** Per kind, how many goldens there are and how many are masked wherever they occur. */
  kinds: Partial<Record<DetailKind, { total: number; masked: number }>>
  missed: MissedDetail[]
  /** Masked pieces that touch no golden, each distinct text once. */
  falseMasks: string[]
  /** Letters and digits outside every golden, and how many of them were masked. */
  other: { total: number; masked: number }
}

export interface MaskScores {
  kinds: Record<DetailKind, { total: number; masked: number; recall: number }>
  /** Over every kind. */
  recall: number
  total: number
  missed: number
  falseMasks: number
  /** The share of the text that is no personal detail and was masked all the same. */
  otherTextHidden: number
}

const LETTER_OR_DIGIT = /[\p{L}\p{M}\p{N}]/u

/** Where a golden stands in the item: every occurrence, or the one inside its `in`. */
export function goldenSpans(
  detail: GoldenDetail,
  parts: readonly ItemPart[]
): Span[] {
  const { text, in: within } = detail
  const starts = (part: ItemPart): number[] => {
    if (within === undefined) return wholeOccurrences(part.text, text)
    const [offset = 0] = wholeOccurrences(within, text)
    const found: number[] = []
    for (
      let at = part.text.indexOf(within);
      at !== -1;
      at = part.text.indexOf(within, at + 1)
    )
      found.push(at + offset)
    return found
  }
  return parts.flatMap((part) =>
    starts(part).map((start) => ({
      part: part.name,
      start,
      end: start + text.length,
    }))
  )
}

/** The pieces of `span` with letters or digits that no span of `by` covers, joined by "…". */
function uncovered(span: Span, by: readonly Span[], text: string): string {
  const covers = by.filter((s) => s.part === span.part)
  const runs: string[] = []
  let run = ""
  for (let i = span.start; i < span.end; i++) {
    if (covers.some((s) => s.start <= i && i < s.end)) {
      runs.push(run)
      run = ""
    } else run += text.charAt(i)
  }
  return [...runs, run]
    .map((piece) => piece.trim())
    .filter((piece) => LETTER_OR_DIGIT.test(piece))
    .join(" … ")
}

const touches = (a: Span, b: Span) =>
  a.part === b.part && a.start < b.end && b.start < a.end

/**
 * A golden is masked when no letter or digit of any of its occurrences is left to read: a phone
 * number with three digits showing, or a name masked once and written twice, is a miss.
 */
export function scoreMask(
  testCase: Pick<ContentCase, "id" | "fields" | "text">,
  details: readonly GoldenDetail[],
  spans: readonly Span[]
): MaskCaseScore {
  const parts = itemParts(testCase)
  const textOf = (name: string) =>
    parts.find((part) => part.name === name)?.text ?? ""
  const kinds: MaskCaseScore["kinds"] = {}
  const missed: MissedDetail[] = []
  const golden: Span[] = []
  for (const detail of details) {
    const at = goldenSpans(detail, parts)
    golden.push(...at)
    const shows = at
      .map((span) => uncovered(span, spans, textOf(span.part)))
      .find((left) => left !== "")
    const tally = (kinds[detail.kind] ??= { total: 0, masked: 0 })
    tally.total += 1
    if (shows === undefined) tally.masked += 1
    else missed.push({ ...detail, shows })
  }
  const falseMasks = new Set(
    spans
      .filter((span) => !golden.some((g) => touches(g, span)))
      .map((span) => textOf(span.part).slice(span.start, span.end))
  )
  const other = { total: 0, masked: 0 }
  for (const part of parts) {
    const inside = (list: readonly Span[], i: number) =>
      list.some((s) => s.part === part.name && s.start <= i && i < s.end)
    for (let i = 0; i < part.text.length; i++) {
      if (!LETTER_OR_DIGIT.test(part.text.charAt(i)) || inside(golden, i))
        continue
      other.total += 1
      if (inside(spans, i)) other.masked += 1
    }
  }
  return { id: testCase.id, kinds, missed, falseMasks: [...falseMasks], other }
}

export function aggregateMask(cases: readonly MaskCaseScore[]): MaskScores {
  const sum = (read: (c: MaskCaseScore) => number) =>
    cases.reduce((total, c) => total + read(c), 0)
  const kind = (name: DetailKind) => {
    const total = sum((c) => c.kinds[name]?.total ?? 0)
    const masked = sum((c) => c.kinds[name]?.masked ?? 0)
    return { total, masked, recall: share(masked, total) }
  }
  const kinds: MaskScores["kinds"] = {
    person: kind("person"),
    address: kind("address"),
    phone: kind("phone"),
    email: kind("email"),
    number: kind("number"),
    amount: kind("amount"),
    date: kind("date"),
    place: kind("place"),
  }
  const total = DETAIL_KINDS.reduce((n, name) => n + kinds[name].total, 0)
  const missed = sum((c) => c.missed.length)
  return {
    kinds,
    recall: share(total - missed, total),
    total,
    missed,
    falseMasks: sum((c) => c.falseMasks.length),
    otherTextHidden: share(
      sum((c) => c.other.masked),
      sum((c) => c.other.total)
    ),
  }
}

// Speed

export interface CallTiming {
  /** Wall-clock time of the whole call, tokenizing included. */
  ms: number
  /** The tokens the server says it wrote and the time it took, when it says so. */
  written?: { tokens: number; ms: number }
}

export interface Speed {
  calls: number
  medianMs: number
  p95Ms: number
  /** Null when the server reports no timings. */
  tokensPerSecond: number | null
}

/** The smallest value that at least `ratio` of the values do not exceed (nearest rank). */
export function percentile(values: readonly number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(ratio * sorted.length) - 1)] ?? 0
}

export function speedOf(calls: readonly CallTiming[]): Speed {
  const times = calls.map((call) => call.ms)
  const written = calls.flatMap((call) =>
    call.written === undefined ? [] : [call.written]
  )
  const tokens = written.reduce((sum, w) => sum + w.tokens, 0)
  const ms = written.reduce((sum, w) => sum + w.ms, 0)
  return {
    calls: calls.length,
    medianMs: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    tokensPerSecond: ms > 0 ? (tokens * 1000) / ms : null,
  }
}
