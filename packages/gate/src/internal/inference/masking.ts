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

type LabelKind =
  | "LINK"
  | "EMAIL"
  | "PHONE"
  | "NUMBER"
  | "CODE"
  | "ADDRESS"
  | "PERSON"
  | "OTHER"

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
const LABEL_LENGTH = 6
/**
 * A label, with its kind as the first group. Its length is fixed, so it is found even where the
 * text goes on without a space: a@example.invalid(555) 010-0100 leaves two labels in a row.
 */
const LABEL = /(LINK|EMAIL|PHONE|NUMBER|CODE|ADDRESS|PERSON|OTHER)_[A-Z]{6}/g

// Every pattern below runs on mail anyone can send, so none may backtrack without a bound: each
// repeat is bounded, or starts only where its run starts.

type Rule = {
  kind: LabelKind
  pattern: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string, text: string, index: number) => boolean
}

const digitCount = (text: string) => text.replace(/\D/g, "").length

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu
const EMAIL = /(?<![^\s<>()[\]"',;:&])[^\s<>()[\]"',;:&]+@[^\s<>()[\]"',;:&]+/gu
/** It may go on over a line break, but not into a house number that starts the next line. */
const INTERNATIONAL_PHONE =
  /\+\d(?:[\d().-]|[^\S\n]|\n(?!\d{1,6}[^\S\n]+\p{L})){6,}\d/gu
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

/**
 * A phone number starts here: 202 555 0199, 020 7946 0999, 0664 123 4567, 06 12 34 56 78 or
 * 0171 1234567. No account or card number is grouped like this, so none goes on into it.
 */
const PHONE_AHEAD =
  "(?:(?:0\\d|\\d{3})[ \\u00a0.-]\\d{3,4}[ \\u00a0.-]\\d{3,4}|(?:0\\d{3}|1[38]00)[ \\u00a0.-]\\d{3}[ \\u00a0.-]\\d{3,4}|0\\d(?:[ \\u00a0.-]\\d{2}){4}|0\\d{2,3}[ \\u00a0.-]\\d{5,8})(?!\\d)"
/** Between two groups of an IBAN. */
const IBAN_GAP = `[\\s-](?!${PHONE_AHEAD})`

/** Numbers that open an account. They go before the shorter shapes, which could take part of one. */
const ACCOUNT_NUMBERS: readonly Rule[] = [
  // An IBAN: country, check digits, a bank code, then groups of four that hold a digit. Words of
  // four letters after it are left alone, unless another group with a digit follows.
  {
    kind: "NUMBER",
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}_])[A-Z]{2}\\d{2}(?:[A-Z\\d]{11,30}|(?:${IBAN_GAP}[A-Z\\d]{4})(?:${IBAN_GAP}(?:[A-Z]{4}${IBAN_GAP})?(?=[A-Z]{0,3}\\d)[A-Z\\d]{4}){1,7}(?:${IBAN_GAP}(?=[A-Z]{0,2}\\d)[A-Z\\d]{1,3})?)(?![\\p{L}\\p{N}_])`,
      "giu"
    ),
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

/**
 * A card number in groups of four, but not a list of years. An area code before it goes too: a
 * phone number with only a space after it would otherwise lose its last groups to the card.
 */
const CARD_GROUPS: Rule = {
  kind: "NUMBER",
  pattern: new RegExp(
    `(?<!\\d)(?!(?:(?:19|20)\\d{2}${GAP}){2}(?:19|20)\\d{2}(?!\\d))(?:0\\d{1,2}${GAP})?\\d{4}(?:${GAP}(?!${PHONE_AHEAD})\\d{4}){2,}(?!\\d)(?:[ \\t.\\-\\u00a0\\u2010-\\u2015]{1,3}(?!${PHONE_AHEAD})(?:\\d{3}(?!\\d)|\\d{1,2}(?!\\d|[/:.,]\\d|\\s[A-Z])))?`,
    "g"
  ),
}

/**
 * An area code of three digits, then 3-4, with any gaps and brackets and a country code or not:
 * 202 555-0199, 1(202)555-0199, 011 202 555 0199. It goes before street addresses, which would
 * otherwise take its last group for a house number. In 4444 020 7946 0999 the phone starts at 020.
 */
const AREA_PHONE: Rule = {
  kind: "PHONE",
  pattern:
    /(?<!\d)(?!\d{4}[ \u00a0.-]0\d{2}[ \u00a0.-]\d{4}[ \u00a0.-]\d{4}(?!\d))(?:\d{1,3}[ \u00a0.-]{0,2})?\(?\d{3}\)?[ \u00a0.-]{0,2}\d{3}[ \u00a0.-]?\d{4}(?!\d)/g,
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

/** 555-0100. After every longer phone shape, the owner's too, or it would take the end of one. */
const LOCAL_PHONE: Rule = {
  kind: "PHONE",
  pattern: /(?<![\d-])\d{3}-\d{4}(?![\d-])/g,
}

const ACCOUNT_GROUPS: readonly Rule[] = [
  // A sort code. Its shape is also a short date's; a leaked account costs more than a hidden date.
  { kind: "NUMBER", pattern: /(?<![\d-])\d{2}-\d{2}-\d{2}(?!\d)/g },
  // Three or more groups joined by hyphens, 8 digits or more, that are not a date with its year.
  {
    kind: "NUMBER",
    pattern:
      /(?<![\d-])(?!(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?![\d-])|\d{1,2}-\d{1,2}-(?:19|20)\d{2}(?![\d-]))\d{1,12}(?:-\d{1,12}){2,}/g,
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

/** The label for a pattern of the owner's sensitivity config, by the names the shipped one uses. */
const PATTERN_KINDS: Readonly<Record<string, LabelKind>> = {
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

/** Kinds whose patterns already start and end where the thing itself does. */
const WHOLE_ALREADY: ReadonlySet<LabelKind> = new Set([
  "LINK",
  "EMAIL",
  "PERSON",
])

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

const PHONE_NEXT = new RegExp(PHONE_AHEAD, "y")
/** The end of a phone number written with spaces, as before the slash in 0161 496 0999/2. */
const PHONE_BEFORE = /\d{3}\)?[ \u00a0]\d{3,4}$|\d{2}(?:[ \u00a0]\d{2}){3}$/

/** Whether another number starts at `index`, which the one before must not take a part of. */
const phoneAt = (text: string, index: number) => {
  PHONE_NEXT.lastIndex = index
  return PHONE_NEXT.test(text)
}

/**
 * Widens a match that stops inside a word or a run of digits to the whole of it, so no part of
 * the number stays readable next to its label.
 */
function wholeRun(
  text: string,
  from: number,
  start: number,
  end: number
): { start: number; end: number } {
  for (;;) {
    if (start > from && at(text, start - 1, WORD_CHARACTER)) start -= 1
    else if (
      start - 1 > from &&
      joins(text, start - 1) &&
      !(
        at(text, start, DIGIT) &&
        PHONE_BEFORE.test(text.slice(Math.max(from, start - 12), start - 1))
      )
    )
      start -= 2
    else break
  }
  for (;;) {
    if (at(text, end, WORD_CHARACTER)) end += 1
    else if (joins(text, end) && !phoneAt(text, end + 1)) end += 2
    else break
  }
  return { start, end }
}

/** Masks every text with one shared table, so the same value gets the same label throughout. */
export function maskTexts(
  texts: readonly string[],
  names: readonly string[],
  patterns: SensitivityPatterns,
  random: (max: number) => number = randomInt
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
  // The order matters: what one step takes, no later step can split. Names first, so a number
  // joined to one by a hyphen cannot take its first letters. Account numbers go before phones, but
  // cards in groups of four after them: a phone cannot take part of one, and such a card could
  // take the last group of a phone before it.
  const people = new Map(
    [...names]
      .sort((a, b) => b.length - a.length)
      .flatMap((name) => namePatterns(name, all, folded))
      .map((pattern) => [String(pattern), pattern])
  )
  const steps: Rule[] = [
    { kind: "LINK", pattern: LINK },
    { kind: "EMAIL", pattern: EMAIL },
    ...[...people.values()].map((pattern) => ({
      kind: "PERSON" as const,
      pattern,
    })),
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

  const maskPiece = (piece: string, { kind, pattern, accept }: Rule) => {
    const spans: { start: number; end: number }[] = []
    for (const found of piece.matchAll(pattern)) {
      const [match] = found
      if (match === "" || accept?.(match, piece, found.index) === false)
        continue
      const last = spans.at(-1)
      const end = found.index + match.length
      if (last !== undefined && found.index < last.end) {
        // The match before was widened into this one: they are one run, so one label takes both.
        if (end > last.end)
          last.end = wholeRun(piece, last.start, last.start, end).end
      } else if (WHOLE_ALREADY.has(kind)) {
        spans.push({ start: found.index, end })
      } else spans.push(wholeRun(piece, last?.end ?? 0, found.index, end))
    }
    let out = ""
    let read = 0
    for (const { start, end } of spans) {
      out += piece.slice(read, start) + labelFor(kind, piece.slice(start, end))
      read = end
    }
    return out + piece.slice(read)
  }

  /** Replaces matches outside the labels already placed, so a label is never masked again. */
  const apply = (text: string, rule: Rule): string => {
    let out = ""
    let read = 0
    for (const found of text.matchAll(LABEL)) {
      if (!originals.has(found[0])) continue
      out += maskPiece(text.slice(read, found.index), rule) + found[0]
      read = found.index + found[0].length
    }
    return out + maskPiece(text.slice(read), rule)
  }

  const masked = texts.map((text) => steps.reduce(apply, text))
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
