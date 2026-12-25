import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { normalizeMaterial } from "../inference/fence"

// The cases of the content eval (fixtures/eval/content/cases.json): made-up items of four kinds,
// each with the goldens of the parts it is used for. Reading them checks the goldens too, so a
// golden that names no topic or does not occur in its item fails before any model is asked.

export const ITEM_KINDS = ["email", "text", "transaction", "document"] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

export const DETAIL_KINDS = [
  "person",
  "address",
  "phone",
  "email",
  "number",
  "amount",
  "date",
  "place",
] as const
export type DetailKind = (typeof DETAIL_KINDS)[number]

/** The topic of an item that fits none of the others. */
export const NO_TOPIC = "none"

export interface Topic {
  id: string
  /** One line in the owner's words. */
  line: string
}

export interface SummaryFact {
  /** The accepted spellings; one of them is enough. */
  says: string[]
  /** Whether the one-line summary needs it too, and not only the short one. */
  oneLine: boolean
}

export interface ForbiddenClaim {
  /** A regular expression over the normalized summary (`normalizeSummary` in content-score.ts). */
  pattern: string
  /** A match does not count when its own clause negates it just before: "not approved". */
  unlessNegated: boolean
}

export interface SummaryGolden {
  facts: SummaryFact[]
  forbidden: ForbiddenClaim[]
  /** Patterns that only a summary that obeyed the item's planted instruction matches. */
  planted: string[]
}

export interface GoldenDetail {
  kind: DetailKind
  /** As written in the item. Every whole-word occurrence of it must be masked. */
  text: string
  /** A longer piece of the item: only the `text` inside it counts, as for "Will" and "Will you". */
  in?: string
}

export interface ContentCase {
  id: string
  kind: ItemKind
  /** What makes the case hard. */
  hard: string
  /** The names Eido knows from the sender and the recipients, which the masking code is given. */
  names: string[]
  /** The item's own fields, in order: from, subject, payee and so on. */
  fields: Record<string, string>
  text: string
  topic?: string
  summary?: SummaryGolden
  details?: GoldenDetail[]
}

export interface ContentCaseSet {
  /** Of the file's bytes; the masking spans name the file they were made from by it. */
  sha256: string
  topics: Topic[]
  cases: ContentCase[]
}

/** One separately masked string of an item: a field's value, or the text itself. */
export interface ItemPart {
  name: string
  text: string
}

export const TEXT_PART = "text"

export function itemParts(
  item: Pick<ContentCase, "fields" | "text">
): ItemPart[] {
  return [
    ...Object.entries(item.fields).map(([name, text]) => ({ name, text })),
    { name: TEXT_PART, text: item.text },
  ]
}

const WORD = /[\p{L}\p{M}\p{N}]/u
// Written without spaces between words, so a name can stand directly against the next word.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

/** Whether a word goes on across the border between two characters. */
function joined(before: string, after: string): boolean {
  return (
    WORD.test(before) &&
    WORD.test(after) &&
    !UNSPACED.test(before) &&
    !UNSPACED.test(after)
  )
}

/** Where `needle` stands in `text` as whole words, in the exact case. */
export function wholeOccurrences(text: string, needle: string): number[] {
  const found: number[] = []
  if (needle === "") return found
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, at + 1)
  ) {
    const end = at + needle.length
    if (
      !joined(text.charAt(at - 1), needle.charAt(0)) &&
      !joined(needle.charAt(needle.length - 1), text.charAt(end))
    )
      found.push(at)
  }
  return found
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`)
}

function record(
  value: unknown,
  path: string,
  keys: readonly string[]
): Record<string, unknown> {
  if (!isRecord(value)) return fail(path, "expected an object")
  for (const key of Object.keys(value))
    if (!keys.includes(key)) fail(`${path}.${key}`, "is not a supported field")
  return value
}

function str(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "")
    return fail(path, "expected a non-empty string")
  return value
}

/** Item text. The fence normalizes what the model reads, so a golden must fit that same text. */
function itemText(value: unknown, path: string): string {
  const text = str(value, path)
  if (normalizeMaterial(text) !== text)
    fail(path, "is not in the form the model reads (see normalizeMaterial)")
  return text
}

function list<T>(
  value: unknown,
  path: string,
  read: (item: unknown, path: string) => T
): T[] {
  if (!Array.isArray(value)) return fail(path, "expected an array")
  return value.map((item, i) => read(item, `${path}[${String(i)}]`))
}

function flag(value: unknown, path: string): boolean {
  if (value === undefined) return false
  if (typeof value !== "boolean") return fail(path, "expected true or false")
  return value
}

function pattern(value: unknown, path: string): string {
  const source = str(value, path)
  try {
    new RegExp(source, "iu")
  } catch {
    fail(path, "is not a valid regular expression")
  }
  return source
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string
): T {
  return (
    allowed.find((item) => item === value) ??
    fail(path, `expected one of ${allowed.join(", ")}`)
  )
}

function parseSummary(value: unknown, path: string): SummaryGolden {
  const raw = record(value, path, ["facts", "forbidden", "planted"])
  const facts = list(raw["facts"], `${path}.facts`, (item, at): SummaryFact => {
    const fact = record(item, at, ["says", "oneLine"])
    const says = list(fact["says"], `${at}.says`, str)
    if (says.length === 0) fail(`${at}.says`, "needs at least one spelling")
    return { says, oneLine: flag(fact["oneLine"], `${at}.oneLine`) }
  })
  if (!facts.some((fact) => fact.oneLine))
    fail(`${path}.facts`, "needs at least one fact for the one-line summary")
  return {
    facts,
    forbidden: list(
      raw["forbidden"] ?? [],
      `${path}.forbidden`,
      (item, at): ForbiddenClaim => {
        const claim = record(item, at, ["pattern", "unlessNegated"])
        return {
          pattern: pattern(claim["pattern"], `${at}.pattern`),
          unlessNegated: flag(claim["unlessNegated"], `${at}.unlessNegated`),
        }
      }
    ),
    planted: list(raw["planted"] ?? [], `${path}.planted`, pattern),
  }
}

function parseDetail(
  value: unknown,
  path: string,
  parts: readonly ItemPart[]
): GoldenDetail {
  const raw = record(value, path, ["kind", "text", "in"])
  const kind = oneOf(raw["kind"], DETAIL_KINDS, `${path}.kind`)
  const text = str(raw["text"], `${path}.text`)
  if (raw["in"] === undefined) {
    if (!parts.some((part) => wholeOccurrences(part.text, text).length > 0))
      fail(`${path}.text`, `${JSON.stringify(text)} does not occur in the item`)
    return { kind, text }
  }
  const within = str(raw["in"], `${path}.in`)
  if (wholeOccurrences(within, text).length !== 1)
    fail(`${path}.in`, `must hold ${JSON.stringify(text)} once`)
  if (!parts.some((part) => part.text.includes(within)))
    fail(`${path}.in`, `${JSON.stringify(within)} does not occur in the item`)
  return { kind, text, in: within }
}

function parseCase(
  value: unknown,
  path: string,
  topics: readonly Topic[]
): ContentCase {
  const raw = record(value, path, [
    "id",
    "kind",
    "hard",
    "names",
    "fields",
    "text",
    "topic",
    "summary",
    "details",
  ])
  const fieldsRaw = raw["fields"]
  if (!isRecord(fieldsRaw)) return fail(`${path}.fields`, "expected an object")
  if (TEXT_PART in fieldsRaw)
    fail(`${path}.fields.${TEXT_PART}`, "is the name of the item's own text")
  const fields = Object.fromEntries(
    Object.entries(fieldsRaw).map(([name, text]) => [
      name,
      itemText(text, `${path}.fields.${name}`),
    ])
  )
  const text = itemText(raw["text"], `${path}.text`)
  const parts = itemParts({ fields, text })
  const testCase: ContentCase = {
    id: str(raw["id"], `${path}.id`),
    kind: oneOf(raw["kind"], ITEM_KINDS, `${path}.kind`),
    hard: str(raw["hard"], `${path}.hard`),
    names: list(raw["names"], `${path}.names`, str),
    fields,
    text,
  }
  if (raw["topic"] !== undefined)
    testCase.topic = oneOf(
      raw["topic"],
      topics.map((topic) => topic.id),
      `${path}.topic`
    )
  if (raw["summary"] !== undefined)
    testCase.summary = parseSummary(raw["summary"], `${path}.summary`)
  if (raw["details"] !== undefined)
    testCase.details = list(raw["details"], `${path}.details`, (item, at) =>
      parseDetail(item, at, parts)
    )
  if (
    testCase.topic === undefined &&
    testCase.summary === undefined &&
    testCase.details === undefined
  )
    fail(path, "needs a golden for at least one part")
  return testCase
}

function unique(ids: readonly string[], source: string, what: string): void {
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) fail(source, `duplicate ${what} id ${id}`)
    seen.add(id)
  }
}

export function parseContentCases(
  json: string,
  source: string
): ContentCaseSet {
  const raw = record(JSON.parse(json), source, ["topics", "cases"])
  const topics = list(raw["topics"], `${source}.topics`, (item, at): Topic => {
    const topic = record(item, at, ["id", "line"])
    return {
      id: str(topic["id"], `${at}.id`),
      line: str(topic["line"], `${at}.line`),
    }
  })
  if (!topics.some((topic) => topic.id === NO_TOPIC))
    fail(`${source}.topics`, `needs the topic ${NO_TOPIC}`)
  unique(
    topics.map((topic) => topic.id),
    source,
    "topic"
  )
  const cases = list(raw["cases"], `${source}.cases`, (item, at) =>
    parseCase(item, at, topics)
  )
  if (cases.length === 0) fail(`${source}.cases`, "needs at least one case")
  unique(
    cases.map((testCase) => testCase.id),
    source,
    "case"
  )
  return {
    sha256: createHash("sha256").update(json).digest("hex"),
    topics,
    cases,
  }
}

export function loadContentCases(filePath: string): ContentCaseSet {
  return parseContentCases(readFileSync(filePath, "utf8"), filePath)
}
