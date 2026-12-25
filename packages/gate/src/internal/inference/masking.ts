import { randomInt } from "node:crypto"
import type { SensitivityPatterns } from "../sensitivity"

// Masking for the one kind of mail that may leave the Mac (ADR 0012, Lumo amendment). Links,
// addresses, phone numbers, long numbers, codes, street addresses and the names of the people on
// the thread are swapped for labels before the request is built, and swapped back in the reply.
// The table lives in one closure for one request: it is never stored, logged or returned, and the
// labels are random, so two requests about the same person share nothing.
//
// Masking lowers what a reader learns; it does not make mail anonymous. A person named only in
// the body, or a fact that identifies someone, stays. The ADR says so.

export type Masked = {
  texts: readonly string[]
  /** Puts the originals back in reply text. A label this request did not make is left as it is. */
  restore: (text: string) => string
}

export type LabelKind =
  | "LINK"
  | "EMAIL"
  | "PHONE"
  | "NUMBER"
  | "CODE"
  | "ADDRESS"
  | "PERSON"
  | "AMOUNT"
  | "DATE"
  | "OTHER"

/** What a live request leaves readable; the content eval also measures the masking with it. */
export type HideOptions = { amounts?: boolean; dates?: boolean }

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
const LABEL_LENGTH = 6
/**
 * A label, with its kind as the first group. Its length is fixed, so it is found even where the
 * text goes on without a space: a@example.invalid(555) 010-0100 leaves two labels in a row. A
 * reply may write DATE_PERSON_ABCDEF, where the label is PERSON_ABCDEF.
 */
export const LABEL =
  /(LINK|EMAIL|PHONE|NUMBER|CODE|ADDRESS|PERSON|AMOUNT|DATE|OTHER)_(?!(?:NUMBER|PERSON|AMOUNT)_)[A-Z]{6}/g

// Every pattern below runs on mail anyone can send, so none may backtrack without a bound: each
// repeat is bounded, or starts only where its run starts.

/** One shape of detail. The remote assistant's redaction adds its own (assistant/redact.ts). */
export type Rule = {
  kind: LabelKind
  pattern: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string, text: string, index: number) => boolean
  /** Looks for the next find inside this one too, where the shape may take a part of the next. */
  overlapping?: true
}

const digitCount = (text: string) => text.replace(/\D/g, "").length

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu
const EMAIL = /(?<![^\s<>()[\]"',;:&])[^\s<>()[\]"',;:&]+@[^\s<>()[\]"',;:&]+/gu
/** Taken out in this order before any other rule reads the text. */
export const LINKS: readonly Rule[] = [
  { kind: "LINK", pattern: LINK },
  { kind: "EMAIL", pattern: EMAIL },
]
const INTERNATIONAL_PHONE = /\+\d[\d\s().-]{6,}\d/g
const STREET =
  /\b\d{1,6}\s+(?:[\p{Lu}\d][\p{L}\d.'’-]*\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|terrace|parkway|pkwy|circle)\b\.?/giu
/** Capitals and digits together, as in a booking or tracking code. */
const CODE: Rule = {
  kind: "CODE",
  pattern: /\b[A-Z0-9][A-Z0-9-]{4,}\b/g,
  // The digit and the capital may stand in the word the code is joined to: 8841-Hudson.
  accept: (_match, text, index) => {
    const joined = /[A-Z0-9-]*/y
    joined.lastIndex = index
    const [run = ""] = joined.exec(text) ?? []
    return /\d/.test(run) && /[A-Z]/.test(run)
  },
}
const LONG_NUMBER = /\b\d{5,}\b/g

/** What may stand between two groups of one long number. */
const GAP = "[\\s.\\-\\u2010-\\u2015]{1,3}"

/** Numbers that open an account. */
const ACCOUNT_NUMBERS: readonly Rule[] = [
  // An IBAN: country, check digits, a bank code, then groups of four that hold a digit. Words of
  // four letters after it are left alone, unless another group with a digit follows.
  {
    kind: "NUMBER",
    pattern:
      /(?<![\p{L}\p{N}_])[A-Z]{2}\d{2}(?:[A-Z\d]{11,30}|(?:[\s-][A-Z\d]{4})(?:[\s-](?:[A-Z]{4}[\s-])?(?=[A-Z]{0,3}\d)[A-Z\d]{4}){1,7}(?:[\s-](?=[A-Z]{0,2}\d)[A-Z\d]{1,3})?)(?![\p{L}\p{N}_])/giu,
    accept: (match) =>
      digitCount(match) >= 8 && match.replace(/[\s-]/g, "").length >= 15,
  },
  // A card number without gaps, and any longer run of digits.
  { kind: "NUMBER", pattern: /\d{13,}/g },
  // The 4-6-5 and 4-6-4 groups some cards use.
  {
    kind: "NUMBER",
    pattern: new RegExp(`(?<!\\d)\\d{4}${GAP}\\d{6}${GAP}\\d{4,5}(?!\\d)`, "g"),
  },
]

/** A card number in groups of four, but not a list of years. */
const CARD_GROUPS: Rule = {
  kind: "NUMBER",
  pattern: new RegExp(
    `(?<!\\d)(?!(?:(?:19|20)\\d{2}${GAP}){2}(?:19|20)\\d{2}(?!\\d))\\d{4}(?:${GAP}\\d{4}){2,}(?!\\d)(?:[ \\t.\\-\\u00a0\\u2010-\\u2015]{1,3}(?:\\d{3}(?!\\d)|\\d{1,2}(?!\\d|[/:.,]\\d|\\s[A-Z])))?`,
    "g"
  ),
}

/**
 * An area code of three digits, then 3-4, with any gaps and brackets and a country code or not:
 * 202 555-0199, 1(202)555-0199, 011 202 555 0199.
 */
const AREA_PHONE: Rule = {
  kind: "PHONE",
  overlapping: true,
  pattern:
    /(?<!\d)(?:\d{1,3}[ \u00a0.-]{0,2})?\(?\d{3}\)?[ \u00a0.-]{0,2}\d{3}[ \u00a0.-]?\d{4}(?!\d)/g,
}

const NATIONAL_PHONES: readonly Rule[] = [
  // The 00 form of an international number.
  {
    kind: "PHONE",
    pattern:
      /(?<!\d)00[1-9](?:[ \u00a0\u202f().\u2010-\u2015-]{0,3}\d){7,13}(?!\d)/g,
  },
  // A leading 0 and 9 to 15 digits in any grouping, but not a date before another number, from its
  // start (05.07.2027 1030) or from its middle, and not the zeros of a large round number.
  {
    kind: "PHONE",
    overlapping: true,
    pattern:
      /(?<!\d|(?:19|20)\d{2}[./-](?:\d{2}[./-])?|\d[./-](?=\d{2}[./-](?:19|20)\d{2}(?!\d)))(?!\d{2}([./-])\d{1,2}\1(?:19|20)?\d{2}(?!\d|\1\d))\(?0(?!00)\d(?:[ \u00a0\u202f().\u2010-\u2015-]{0,3}\d){7,13}(?<=\d{2})(?!\d)/g,
  },
  // Three groups of three.
  {
    kind: "PHONE",
    pattern:
      /(?<!\d)\(\d{3}\)[ \u00a0.-]{0,2}\d{3}[ \u00a0.-]?\d{3}(?!\d)|(?<!\d)\d{3}([ \u00a0-])\d{3}\1(?!000)\d{3}(?!\d)/g,
  },
  // Shared-cost numbers such as 1300 555 010.
  { kind: "PHONE", pattern: /(?<!\d)1[38]00([ -])\d{3}\1\d{3}(?!\d)/g },
]

/** 555-0100. */
const LOCAL_PHONE: Rule = {
  kind: "PHONE",
  pattern: /(?<![\d-])\d{3}-\d{4}(?![\d-])/g,
}

const ACCOUNT_GROUPS: readonly Rule[] = [
  // A sort code. Its shape is also a short date's; a leaked account costs more than a hidden date.
  { kind: "NUMBER", pattern: /(?<!\d-?)\d{2}-\d{2}-\d{2}(?!\d)/g },
  // Three or more groups joined by hyphens, 8 digits or more, that are not a date with its year.
  {
    kind: "NUMBER",
    pattern:
      /(?<!\d-?)(?!(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?![\d-])|\d{1,2}-\d{1,2}-(?:19|20)\d{2}(?![\d-]))\d{1,12}(?:-\d{1,12}){2,}/g,
    accept: (match) => digitCount(match) >= 8,
  },
  // The 3-2-4 groups of a US social security number, with spaces.
  { kind: "NUMBER", pattern: /(?<!\d)\d{3} \d{2} \d{4}(?!\d)/g },
  // Digits in spaced groups that the text itself calls an account or a sort code.
  {
    kind: "NUMBER",
    pattern:
      /(?<=\b(?:account|acct|a\/c|sort[ -]?code)(?: (?:number|no|num))?(?: is)?[\s.:#]{1,3})\d(?:[ -]?\d){5,19}(?!\d)/gi,
  },
]

const NUMERAL =
  "(?:\\d{1,3}(?:[,.'’ \\u00a0\\u202f]\\d{3}){1,5}(?!\\d)(?:[.,]\\d{1,2}(?!\\d))?|\\d{1,15}(?:[.,]\\d{1,2}(?!\\d))?)"
const MAGNITUDE = "(?:\\s?(?:k|mn?|bn|thousand|million|billion)\\b)?"
const CURRENCY_CODE =
  "(?:USD|EUR|GBP|CHF|CAD|AUD|NZD|JPY|CNY|INR|SEK|NOK|DKK|PLN|CZK|HUF|ZAR|SGD|HKD|KRW|MXN|BRL)"
const CURRENCY_WORD =
  "(?:dollars?|euros?|pounds?|cents?|pence|quid|bucks|francs?|yen|rupees?|pesos?|kron(?:or|er|a|e)|zł|kr)"

const AMOUNTS: readonly Rule[] = [
  // The symbol or the code first: $1,200.00, € 45, US$5k, GBP 1.2m, Rs. 500.
  {
    kind: "AMOUNT",
    pattern: new RegExp(
      `(?:(?<![\\p{L}\\p{N}_])(?:${CURRENCY_CODE}|Rs\\.?|kr\\.?)\\s?\\p{Sc}?|\\p{Sc})\\s?[-−]?${NUMERAL}${MAGNITUDE}(?:\\s?${CURRENCY_CODE}(?![\\p{L}\\p{N}_]))?`,
      "giu"
    ),
  },
  // The symbol, the code or the word last: 1.200,00 €, 45 EUR, 20 dollars, 2 million euros.
  {
    kind: "AMOUNT",
    pattern: new RegExp(
      `(?<!\\d)${NUMERAL}${MAGNITUDE}\\s?(?:\\p{Sc}|(?:${CURRENCY_CODE}|${CURRENCY_WORD})(?![\\p{L}\\p{N}_]))`,
      "giu"
    ),
  },
  // No currency, but written as money: 1,200.00.
  {
    kind: "AMOUNT",
    pattern: /(?<![\d.,])\d{1,3}(?:,\d{3}){1,5}\.\d{2}(?![\d,]|\.\d)/g,
  },
]

const DAY = "(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?"
const MONTH =
  "(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\\b|(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\b\\.?)"
const YEAR = "(?:(?:19|20)\\d{2}|['’]\\d{2})(?!\\d)"
const SPAN = "\\s?(?:[-–—&]|to|and)\\s?"
/** "Only 12 may attend" and "we march 5 miles" are no dates; with a capital, "th" or a year they are. */
const PLAIN_WORD = /^(?:\d{1,2}\s(?:may|march)|(?:may|march)\s\d{1,2})$/

const DATES: readonly Rule[] = [
  // Weekdays; "Sat" and "Sun" only before a number, since they are also words.
  {
    kind: "DATE",
    pattern: /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/gi,
  },
  {
    kind: "DATE",
    pattern:
      /\b(?:Mon|Tues?|Wed|Thu(?:rs?)?|Fri|(?:Sat|Sun)(?=\.?,?\s\d))\b(?!-)/g,
  },
  // 2027-08-02, with a time or without.
  {
    kind: "DATE",
    pattern:
      /(?<![\d.])(?:19|20)\d{2}([-/.])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])(?:[T ][0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\d:]|\.\d)/g,
  },
  // 02/08/2027 and 2.8.2027; with two digits for the year, points need two everywhere: 1.2.10 is
  // a version.
  {
    kind: "DATE",
    pattern:
      /(?<![\w.])(?:(?:0?[1-9]|[12]\d|3[01])([-/.])(?:0?[1-9]|[12]\d|3[01])\1(?:19|20)\d{2}|(?:0?[1-9]|[12]\d|3[01])([-/])(?:0?[1-9]|[12]\d|3[01])\2\d{2}|(?:0[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.\d{2})(?![\d/-]|\.\d)/g,
  },
  // 2 August 2027, the 2nd of August, 2-5 Aug.
  {
    kind: "DATE",
    pattern: new RegExp(
      `(?<![\\w.])(?:${DAY}${SPAN})?${DAY}[\\s-](?:of\\s)?${MONTH}(?:,?[\\s-]${YEAR})?`,
      "gi"
    ),
    accept: (match) => !PLAIN_WORD.test(match),
  },
  // August 2, 2027, Aug 2nd, August 2-5, August 2027.
  {
    kind: "DATE",
    pattern: new RegExp(
      `\\b${MONTH}\\s(?:${YEAR}|${DAY}(?![\\d:])(?:${SPAN}${DAY}(?![\\d:]))?(?:,?\\s${YEAR})?)`,
      "gi"
    ),
    accept: (match) => !PLAIN_WORD.test(match),
  },
  // Times: 14:30, 9:05 pm, 9 am, 9.30pm, 14h30.
  {
    kind: "DATE",
    pattern:
      /(?<![\w:.])(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s?(?:[ap]m\b|[ap]\.m\b\.?))?(?![\d:])|(?:0?[1-9]|1[0-2])(?:\.[0-5]\d)?\s?(?:[ap]m\b|[ap]\.m\b\.?)|(?:[01]?\d|2[0-3])h[0-5]\d\b)/gi,
  },
]

/** The label for a pattern of the owner's sensitivity config, by the names the shipped one uses. */
export const PATTERN_KINDS: Readonly<Record<string, LabelKind>> = {
  email: "EMAIL",
  phone: "PHONE",
  longDigits: "NUMBER",
}

/** Words that open or close an organisation's name and would mask ordinary prose. */
const COMMON = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "via",
  "with",
])

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Lower case for looking up plain letters; the "iu" flags also match a long s with an s. */
const foldCase = (text: string) => text.toLowerCase().replaceAll("ſ", "s")
const PLAIN = /^[\x20-\x7e]*$/

const whole = (body: string, flags: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, flags)

/**
 * The patterns that find one person's name: the full name in any case, then each part of it where
 * it is written as a name (capitalised or in capitals), so "Will" is masked and "will" is not.
 * Only patterns whose words the text holds are built: a request may name hundreds of people, and
 * each pattern reads the whole text.
 */
function namePatterns(name: string, text: string, folded: string): RegExp[] {
  const clean = name.normalize("NFKC").trim()
  const parts = clean
    .split(/[^\p{L}\p{M}\p{N}'’-]+/u)
    .filter((part) => [...part].length >= 2)
  if (parts.length === 0) return []
  const full = parts.every(
    (part) => !PLAIN.test(part) || folded.includes(part.toLowerCase())
  )
    ? [whole(parts.map(escapeRegex).join("[\\s,.]+"), "giu")]
    : []
  const single = parts
    .filter((part) => !COMMON.has(part.toLowerCase()))
    .flatMap((part) => {
      const [first = "", ...rest] = [...part]
      const tail = rest.join("")
      const forms = new Set([
        first.toUpperCase() + tail,
        first.toUpperCase() + tail.toLowerCase(),
        part.toUpperCase(),
      ])
      return [...forms]
        .filter((form) => text.includes(form))
        .map((form) => whole(escapeRegex(form), "gu"))
    })
  return parts.length === 1 ? single : [...full, ...single]
}

const WORD_CHARACTER = /\w/
const DIGIT = /\d/
/** Joins the parts of one number: 48213377/2, 555-010-4477-12, 12345,67. */
const JOINER = /[-.,/\u2010-\u2015]/

/** What a code is made of on both sides of its hyphens: 46-A303-6577, 12-34-56-A7B. */
const CODE_CHARACTER = /[A-Z\d]/

const at = (text: string, index: number, kind: RegExp) =>
  index >= 0 && index < text.length && kind.test(text.charAt(index))

/** Whether the character at `index` joins one number or one code to its next part. */
const joins = (text: string, index: number) =>
  (at(text, index, JOINER) &&
    at(text, index - 1, DIGIT) &&
    at(text, index + 1, DIGIT)) ||
  (at(text, index, /-/) &&
    at(text, index - 1, CODE_CHARACTER) &&
    at(text, index + 1, CODE_CHARACTER))

/**
 * Widens a match that stops inside a word or a run of digits to the whole of it, so no part of
 * the number stays readable next to its label.
 */
function wholeRun(
  text: string,
  start: number,
  end: number
): { start: number; end: number } {
  for (;;) {
    if (at(text, start - 1, WORD_CHARACTER)) start -= 1
    else if (start > 1 && joins(text, start - 1)) start -= 2
    else break
  }
  for (;;) {
    if (at(text, end, WORD_CHARACTER)) end += 1
    else if (joins(text, end)) end += 2
    else break
  }
  return { start, end }
}

type Span = { start: number; end: number; kind: LabelKind; longest: number }

function* overlappingFinds(text: string, pattern: RegExp) {
  pattern.lastIndex = 0
  for (;;) {
    const found = pattern.exec(text)
    if (found === null) return
    yield found
    pattern.lastIndex = found.index + 1
  }
}

/** What one rule finds, each find widened to its whole run; a name or a link ends where it ends. */
function spansOf(
  text: string,
  { kind, pattern, accept, overlapping }: Rule
): Span[] {
  const widen = kind !== "PERSON" && kind !== "LINK" && kind !== "EMAIL"
  const spans: Span[] = []
  const finds = overlapping
    ? overlappingFinds(text, pattern)
    : text.matchAll(pattern)
  for (const { 0: match, index } of finds) {
    if (match === "" || accept?.(match, text, index) === false) continue
    const last = spans.at(-1)
    const end = index + match.length
    // A run the find before was widened to is not walked again.
    if (last !== undefined && end <= last.end) continue
    const whole = widen ? wholeRun(text, index, end) : { start: index, end }
    spans.push({ ...whole, kind, longest: match.length })
  }
  return spans
}

/** Spans in order, with those that overlap made one, named after the longest find in it. */
function joined(spans: readonly Span[]): Span[] {
  const out: Span[] = []
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1)
    if (last === undefined || span.start >= last.end) {
      out.push(span)
      continue
    }
    const named = span.longest > last.longest ? span : last
    out[out.length - 1] = {
      start: last.start,
      end: Math.max(last.end, span.end),
      kind: named.kind,
      longest: named.longest,
    }
  }
  return out
}

function replaceSpans(
  text: string,
  spans: readonly Span[],
  by: (part: string, kind: LabelKind) => string
): string {
  let out = ""
  let read = 0
  for (const { start, end, kind } of spans) {
    out += text.slice(read, start) + by(text.slice(start, end), kind)
    read = end
  }
  return out + text.slice(read)
}

/** The rules for phone numbers, account numbers, codes and street addresses, and the owner's own. */
export function detailRules(patterns: SensitivityPatterns): Rule[] {
  return [
    ...ACCOUNT_NUMBERS,
    { kind: "PHONE", pattern: INTERNATIONAL_PHONE },
    AREA_PHONE,
    CARD_GROUPS,
    { kind: "ADDRESS", pattern: STREET },
    ...NATIONAL_PHONES,
    ...ACCOUNT_GROUPS,
    ...Object.entries(patterns).flatMap(([name, source]) => {
      try {
        const pattern = new RegExp(source, "gi")
        return [{ kind: PATTERN_KINDS[name] ?? "OTHER", pattern }]
      } catch {
        // The sensitivity check ignores a malformed pattern the same way.
        return []
      }
    }),
    LOCAL_PHONE,
    CODE,
    { kind: "NUMBER", pattern: LONG_NUMBER },
  ]
}

/**
 * Swaps what the rules find for what `by` returns.
 *
 * Every rule reads the same text, and what overlaps goes under one label. So no rule can uncover
 * a part of what another one hides, in whatever order they stand. Links and mail addresses are
 * taken out before that: a number must not start inside one and leave the end of the next number
 * readable.
 */
export function replaceDetails(
  text: string,
  links: readonly Rule[],
  rules: readonly Rule[],
  by: (part: string, kind: LabelKind) => string
): string {
  let spans: Span[] = []
  let rest = text
  for (const rule of links) {
    const found = spansOf(rest, rule)
    rest = replaceSpans(rest, found, (link) => "<".repeat(link.length))
    spans = spans.concat(found)
  }
  spans = spans.concat(rules.flatMap((rule) => spansOf(rest, rule)))
  return replaceSpans(text, joined(spans), by)
}

/**
 * Masks every text with one shared table, so the same value gets the same label throughout.
 * Amounts and dates stay readable unless `hide` asks for them.
 */
export function maskTexts(
  texts: readonly string[],
  names: readonly string[],
  patterns: SensitivityPatterns,
  {
    hide = {},
    random = randomInt,
  }: { hide?: HideOptions; random?: (max: number) => number } = {}
): Masked {
  const labels = new Map<string, string>()
  const originals = new Map<string, string>()

  const newLabel = (kind: LabelKind): string => {
    for (;;) {
      const letters = Array.from(
        { length: LABEL_LENGTH },
        () => LETTERS[random(LETTERS.length)] ?? "X"
      ).join("")
      const label = `${kind}_${letters}`
      // A label the mail itself holds would be "restored" to something it never stood for.
      if (!originals.has(label) && !texts.some((text) => text.includes(label)))
        return label
    }
  }
  const labelFor = (kind: LabelKind, value: string): string => {
    const known = labels.get(value)
    if (known !== undefined) return known
    const label = newLabel(kind)
    labels.set(value, label)
    originals.set(label, value)
    return label
  }

  const all = texts.join("\n")
  const folded = foldCase(all)
  const people = new Map(
    [...names]
      .sort((a, b) => b.length - a.length)
      .flatMap((name) => namePatterns(name, all, folded))
      .map((pattern) => [String(pattern), pattern])
  )
  const rules: Rule[] = [
    ...[...people.values()].map((pattern) => ({
      kind: "PERSON" as const,
      pattern,
    })),
    ...(hide.dates === true ? DATES : []),
    ...(hide.amounts === true ? AMOUNTS : []),
    ...detailRules(patterns),
  ]

  const masked = texts.map((text) =>
    replaceDetails(text, LINKS, rules, (part, kind) => labelFor(kind, part))
  )
  return {
    texts: masked,
    restore: (text) =>
      text.replace(LABEL, (label) => originals.get(label) ?? label),
  }
}

/**
 * Puts the originals back in a reply that should be JSON: inside each string value, so a quote or
 * a backslash in an original cannot break or extend the JSON. Keys are left alone. A reply that is
 * not JSON is restored as text; core refuses it and answers locally.
 */
export function restoreJson(text: string, restore: Masked["restore"]): string {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return restore(text)
  }
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "string" ? restore(entry) : entry
  )
}
