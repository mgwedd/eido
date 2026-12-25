import { randomInt } from "node:crypto"
import { findPrivate, wholeRun } from "@eido/schemas"
import type { AccessHide, PrivateLabel } from "@eido/schemas"
import type { SensitivityPatterns } from "../sensitivity"

// Masking for the one kind of mail that may leave the Mac (ADR 0012, Lumo amendment). Links,
// addresses, phone numbers, long numbers, codes, street addresses and the names of the people on
// the thread are swapped for labels before the request is built, and swapped back in the reply.
// The table lives in one closure for one request: it is never stored, logged or returned, and the
// labels are random, so two requests about the same person share nothing. What to swap is found by
// the finder in @eido/schemas that every other hiding uses too (ADR 0023).
//
// Masking lowers what a reader learns; it does not make mail anonymous. A person named only in
// the body, or a fact that identifies someone, stays. The ADR says so.

export type Masked = {
  texts: readonly string[]
  /** Puts the originals back in reply text. A label this request did not make is left as it is. */
  restore: (text: string) => string
}

type LabelKind =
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

const KINDS: Readonly<Record<PrivateLabel, LabelKind>> = {
  link: "LINK",
  email: "EMAIL",
  phone: "PHONE",
  address: "ADDRESS",
  number: "NUMBER",
  code: "CODE",
  name: "PERSON",
  other: "OTHER",
}

/** Every kind that holds something with a label. Passwords and sign-in codes always go. */
const HIDE: readonly AccessHide[] = [
  "numbers",
  "amounts",
  "contact",
  "people",
  "sensitive",
]

// Amounts and dates, for the content eval alone. They run on mail anyone can send, so none may
// backtrack without a bound: each repeat is bounded, or starts only where its run starts.

type Rule = {
  kind: LabelKind
  pattern: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string) => boolean
}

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

/** What is never read as an amount or a date, whatever digits it holds. */
const BEFORE_DATES: ReadonlySet<PrivateLabel> = new Set([
  "link",
  "email",
  "name",
])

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

  const asked = [
    ...(hide.dates === true ? DATES : []),
    ...(hide.amounts === true ? AMOUNTS : []),
  ]
  // Only what the finder has whole gets a label. Its guesses stay: a summary needs the words, and
  // a part of a thing could not be put back in its place.
  const mask = (text: string): string => {
    const { stretches } = findPrivate(text, {
      hide: HIDE,
      names,
      terms: {},
      patterns,
    })
    const taken = new Uint8Array(text.length)
    const found: { from: number; to: number; kind: LabelKind }[] = []
    /** Takes what nothing before it took. */
    const take = (start: number, end: number, kind: LabelKind) => {
      let from = start
      while (from < end) {
        while (from < end && taken[from] === 1) from++
        let to = from
        while (to < end && taken[to] === 0) to++
        if (to > from) found.push({ from, to, kind })
        taken.fill(1, from, to)
        from = to
      }
    }
    const labelled = stretches.flatMap((stretch) => {
      const { at, value } = stretch.given ?? stretch
      return stretch.label === undefined
        ? []
        : [{ label: stretch.label, at, end: at + value.length }]
    })
    for (const { label, at, end } of labelled)
      if (asked.length === 0 || BEFORE_DATES.has(label))
        take(at, end, KINDS[label])
    for (const { kind, pattern, accept } of asked)
      for (const match of text.matchAll(pattern)) {
        const end = match.index + match[0].length
        const free = !taken.subarray(match.index, end).includes(1)
        if (!free || accept?.(match[0]) === false) continue
        const whole = wholeRun(text, match.index, end)
        take(whole.start, whole.end, kind)
      }
    if (asked.length > 0)
      for (const { label, at, end } of labelled) take(at, end, KINDS[label])

    let out = ""
    let read = 0
    for (const { from, to, kind } of found.sort((a, b) => a.from - b.from)) {
      out += text.slice(read, from) + labelFor(kind, text.slice(from, to))
      read = to
    }
    return out + text.slice(read)
  }

  const masked = texts.map(mask)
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
