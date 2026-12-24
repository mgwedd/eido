import type { AccessHide } from "../generated/types"
import {
  escapeRegex as escape,
  exactFinder,
  foldCase,
  joined,
  LABEL_KIND,
  PLAIN,
} from "./exact"
import type { Found, PrivateLabel } from "./exact"
import { findSecrets, saysPassword, spansOfAll } from "./passwords"

// Takes the hidden kinds out of a text before a reader outside the Mac gets it (ADR 0023). The
// gate runs it on what leaves, and the owner's test bench runs the same function, so what they
// try is what happens. It works on patterns and on the names eido knows, so it errs towards
// hiding, and it is still a best effort: the screens say so. Passwords and sign-in codes go
// whatever the owner set.

export type HiddenKind = AccessHide | "secret"
export type AccessSegment = { text: string } | { hidden: HiddenKind }

export type MaskOptions = {
  hide: readonly AccessHide[]
  /** The people and companies on the item, as eido knows them. */
  names?: readonly string[]
  /** The owner's words for sensitive subjects, by subject. */
  terms: Readonly<Record<string, readonly string[]>>
  /**
   * The subject or title the text stands under. "Your sign-in code" over a bare "4829" is what says
   * that the number is one.
   */
  under?: string
  /** The owner's own patterns, by name. */
  patterns?: Readonly<Record<string, string>>
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/gu

/** Folds look-alike characters, line breaks among them, and drops invisible ones, so neither hides
 * a match. */
export function foldText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2028\u2029]/gu, "\n")
    .replace(INVISIBLE, "")
}

// Characters that can melt into the one before them when a text is folded: marks, the vowels and
// final consonants of Hangul, and the halfwidth forms of both and of the voiced marks.
const JOINS = "\\p{M}\\u1160-\\u11FF\\u3131-\\u318E\\uFF9E-\\uFFDC"
const PIECE = new RegExp(`[^${JOINS}]?[${JOINS}]*`, "gu")

/** A folded text, with the way from it to the text as given and back. */
type Folded = {
  text: string
  /** The folded stretch that holds this stretch of the given text. */
  fold: (start: number, end: number) => { start: number; end: number }
  /** The stretch of the given text that became this stretch of the folded one. */
  unfold: (start: number, end: number) => { start: number; end: number }
}

function foldKeepingPlace(raw: string): Folded {
  const whole = foldText(raw)
  if (whole === raw) {
    const same = (start: number, end: number) => ({ start, end })
    return { text: raw, fold: same, unfold: same }
  }
  let text = ""
  // Where the piece each character belongs to starts and ends in the other text.
  const rawStart: number[] = []
  const rawEnd: number[] = []
  const textStart: number[] = []
  const textEnd: number[] = []
  let read = 0
  for (const { 0: piece } of raw.matchAll(PIECE)) {
    const folded = foldText(piece)
    for (let i = 0; i < folded.length; i++) {
      rawStart.push(read)
      rawEnd.push(read + piece.length)
    }
    for (let i = 0; i < piece.length; i++) {
      textStart.push(text.length)
      textEnd.push(text.length + folded.length)
    }
    text += folded
    read += piece.length
    // What is dropped goes with the character before it.
    if (folded === "" && rawEnd.length > 0) rawEnd[rawEnd.length - 1] = read
  }
  return {
    text,
    fold: (start, end) => ({
      start: textStart[start] ?? text.length,
      end: textEnd[end - 1] ?? text.length,
    }),
    unfold: (start, end) => ({
      start: rawStart[start] ?? raw.length,
      end: rawEnd[end - 1] ?? raw.length,
    }),
  }
}

/** Sentences, each with the space after it. A title such as "Dr." does not end one. */
export function sentences(text: string): { at: number; text: string }[] {
  const found: { at: number; text: string }[] = []
  const ends = /(?:(?<![.!?])[.!?]+["')\]]{0,8}\s+|\n+)/g
  let start = 0
  for (const end of text.matchAll(ends)) {
    const stop = end.index + end[0].length
    if (
      /\b(?:Dr|Mr|Mrs|Ms|Prof|St|No|vs|e\.g|i\.e)$/i.test(
        text.slice(Math.max(start, end.index - 8), end.index)
      ) &&
      end[0].startsWith(".")
    )
      continue
    found.push({ at: start, text: text.slice(start, stop) })
    start = stop
  }
  if (start < text.length) found.push({ at: start, text: text.slice(start) })
  return found
}

/** The owner's words for sensitive subjects as one pattern, or undefined when there are none. */
function termPattern(terms: MaskOptions["terms"]): RegExp | undefined {
  const words = Object.values(terms)
    .flat()
    .map((term) => escape(term.trim()))
    .filter((term) => term !== "")
  // Beside a letter of another script a word still stands alone, so \b counts too.
  return words.length === 0
    ? undefined
    : new RegExp(
        `(?:(?<![\\p{L}\\p{N}])|\\b)(?:${words.join("|")})(?:(?![\\p{L}\\p{N}])|\\b)`,
        "iu"
      )
}

/** Whether the text is about one of the owner's sensitive subjects. */
export function sensitiveText(
  text: string,
  terms: MaskOptions["terms"]
): boolean {
  const pattern = termPattern(terms)
  // Dropping an invisible character can join a word to the next one, so both are read.
  return (
    pattern !== undefined &&
    (pattern.test(text) || pattern.test(foldText(text)))
  )
}

const NUMBERS: readonly RegExp[] = [
  /\b(?:account|acct|card|policy|case|booking|order|invoice|reference|ref|confirmation|member|membership|routing|iban|passport|licen[cs]e|vin|tracking|ending(?: in)?)\b(?:\s{1,20}(?:number|no\.?|id|code|ending(?: in)?|#))?\s{0,20}[:#]?\s{0,20}[A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}(?:[ ][A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}){0,8}/giu,
  /\b[A-Z]{2}\d{2}[ ]?(?:[A-Z0-9]{4}[ ]?){2,7}[A-Z0-9]{0,4}\b/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d(?:[ .-]?\d){7,}(?![\d,])/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d{5,}(?![\d,])/g,
  /\b(?=[A-Z0-9-]{0,40}\d)(?=[A-Z0-9-]{0,40}[A-Z])[A-Z0-9][A-Z0-9-]{4,40}\b/g,
]

const CONTACT: readonly RegExp[] = [
  /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,62}){0,3}\.(?:com|org|net|io|co|us|uk|gov|edu|info|biz|app|dev|me|ai|invalid|example)\b(?:\/[^\s<>"']*)?/giu,
  /(?<![\d$\u20AC\u00A3\u00A5.,])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]?\d{3,4}(?!\d)/g,
  /(?<!\d)\d{3}[ .-]\d{4}(?!\d)/g,
  /\+\d[\d ().-]{6,20}\d/g,
]

const CURRENCY =
  "usd|eur|gbp|cad|aud|nzd|chf|jpy|dollars?|euros?|pounds?|bucks|cents"
const MONEY =
  /(?:[$\u20AC\u00A3\u00A5\u20B9]|\b(?:usd|eur|gbp|cad|aud|us\$)\s?)\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu
const AMOUNTS: readonly RegExp[] = [
  MONEY,
  new RegExp(
    `\\b\\d[\\d.,]{0,20}(?:\\s?(?:k|m|million|billion|thousand))?\\s?(?:${CURRENCY})\\b`,
    "giu"
  ),
  /\b\d{1,3}(?:\.\d{1,3})?\s?(?:%|percent\b)/giu,
]

const DAY =
  "mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?"
const MONTH =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
const WHEN: readonly RegExp[] = [
  new RegExp(`\\b(?:${DAY})s?\\b`, "giu"),
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s{1,20}\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s{1,20}\\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s{1,20}(?:of\\s{1,20})?(?:${MONTH})\\b(?:,?\\s{1,20}\\d{4})?|\\b(?:${MONTH})\\s{1,20}\\d{4}\\b`,
    "giu"
  ),
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]{4,12}(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g,
  /\b\d{1,2}(?::\d{2}){1,2}\s?(?:[ap]\.?m\.?)?|\b\d{1,2}\s?[ap]\.?m\b\.?/giu,
  /\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last)\s{1,20}(?:week(?:end)?|month|year|morning|afternoon|evening|spring|summer|fall|autumn|winter))\b/giu,
  /(?<=\b(?:in|at|near|from|to|outside|behind)\s)\p{Lu}[\p{L}'\u2019-]{1,60}(?:\s{1,20}\p{Lu}[\p{L}'\u2019-]{1,60}){0,3}/gu,
]

/** Amounts and dates that are no code. "CAD 482913" can be one, so that takes a separator. */
const PLAIN_FIGURES: readonly RegExp[] = [
  /(?<!\p{L})[$\u20AC\u00A3\u00A5\u20B9]\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu,
  /\b(?:usd|eur|gbp|cad|aud|us\$)\s?-?\d{1,3}(?:[.,]\d{1,3}){0,6}(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu,
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s{1,20}\\d{1,2}(?:st|nd|rd|th)?,?\\s{1,20}\\d{4}\\b|\\b\\d{1,2}\\s{1,20}(?:${MONTH})\\s{1,20}\\d{4}\\b`,
    "giu"
  ),
  /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}:\d{2}\s?[ap]\.?m\b/giu,
]

// Day and month names are not people, apart from the few that also are (April, May, June, August).
const NOT_NAMES =
  "Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday|January|February|March|July|September|October|November|December"
// Bounded, since a run of capitals and hyphens can start a word at each of them.
const WORD = `(?!(?:${NOT_NAMES})s?\\b)\\p{Lu}[\\p{L}\\p{M}'\\u2019-]{1,60}`
const PEOPLE: readonly RegExp[] = [
  new RegExp(
    `\\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|Rev|Judge|Officer|Aunt|Uncle)\\.?\\s{1,20}${WORD}(?:\\s{1,20}${WORD}){0,2}`,
    "gu"
  ),
  /\b(?:mom|mum|mother|dad|father|wife|husband|partner|sister|brother|son|daughter|girlfriend|boyfriend|grandma|grandpa)\b/giu,
  // Two or three capitalised words together, or one that does not start a sentence.
  new RegExp(
    `${WORD}(?:\\s{1,20}(?:de|la|van|von|der|of)?\\s?${WORD}){1,2}`,
    "gu"
  ),
  new RegExp(`(?<=[\\p{Ll}\\d,;:&]\\s)${WORD}`, "gu"),
  // A name alone on a line, as a greeting or a signature.
  new RegExp(`(?<=^|\\n)\\s{0,8}${WORD}\\s{0,20},?\\s{0,20}(?=\\n|$)`, "gu"),
]

/** Only for words the text holds: an item may name hundreds of people. */
function nameParts(names: readonly string[], text: string): RegExp[] {
  const folded = foldCase(text)
  const forms = names.flatMap((name) => {
    const parts = foldText(name)
      .split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
      .filter((part) => [...part].length >= 2)
    return [parts.join(" "), ...parts]
  })
  const held = (part: string): boolean =>
    part !== "" &&
    part
      .split(" ")
      .every((word) => !PLAIN.test(word) || folded.includes(foldCase(word)))
  return [...new Set(forms)]
    .filter(held)
    .map(
      (part) =>
        new RegExp(
          `(?<![\\p{L}\\p{N}])${escape(part).replaceAll(" ", "[\\s,.]+")}(?:['\\u2019]s)?(?![\\p{L}\\p{N}])`,
          "giu"
        )
    )
}

/**
 * Whether a text holds a password someone wrote down: what the password manager advice is shown
 * for. It answers yes or no and never hands the password on. A sign-in code that a site sent is
 * not one: it is gone in minutes.
 */
export function holdsPassword(raw: string): boolean {
  return saysPassword(foldText(raw))
}

/** The kinds in the order a stretch is named when two of them cover it. */
const FIRST: readonly HiddenKind[] = [
  "secret",
  "sensitive",
  "contact",
  "numbers",
  "amounts",
  "people",
  "when",
]

/** Where a detail stands. Places can overlap. */
export type PrivatePlace = { kind: HiddenKind; from: number; to: number }

/** Every detail of the kinds asked for, in the folded text. The broad finds can overlap. */
function findMarks(
  raw: string,
  options: MaskOptions
): { folded: Folded; broad: PrivatePlace[]; exact: Found[] } {
  const folded = foldKeepingPlace(raw)
  const { text } = folded
  const broad: PrivatePlace[] = []
  const markAll = (kind: HiddenKind, patterns: readonly RegExp[]) => {
    for (const { from, to } of spansOfAll(text, patterns))
      broad.push({ kind, from, to })
  }

  const parts = sentences(text)
  const secrets = findSecrets(
    text,
    foldText(options.under ?? ""),
    parts,
    spansOfAll(text, PLAIN_FIGURES)
  )
  for (const span of secrets) broad.push({ kind: "secret", ...span })

  const hidden = new Set<AccessHide>(options.hide)
  const about = hidden.has("sensitive") ? termPattern(options.terms) : undefined
  if (about !== undefined)
    for (const part of parts)
      if (about.test(part.text))
        broad.push({
          kind: "sensitive",
          from: part.at,
          to: part.at + part.text.trimEnd().length,
        })
  if (hidden.has("contact")) markAll("contact", CONTACT)
  if (hidden.has("numbers")) markAll("numbers", NUMBERS)
  if (hidden.has("amounts")) markAll("amounts", AMOUNTS)
  if (hidden.has("when")) markAll("when", WHEN)
  if (hidden.has("people"))
    markAll("people", [...nameParts(options.names ?? [], text), ...PEOPLE])

  const find = exactFinder({
    hide: hidden,
    names: options.names ?? [],
    patterns: options.patterns ?? {},
  })
  // An amount is a kind of its own: with amounts shown, the digits of one are not a number.
  const amounts = hidden.has("amounts")
    ? []
    : AMOUNTS.flatMap((pattern) =>
        [...text.matchAll(pattern)].map(({ 0: match, index }) => ({
          start: index,
          end: index + match.length,
        }))
      )
  const exact = joined([
    ...find(text),
    // Folding can join two things that stood apart, so the text as given is read too.
    ...(text === raw
      ? []
      : find(raw).map((each) => ({
          ...each,
          ...folded.fold(each.start, each.end),
        }))),
    // Secrets are labelled only where nothing else in them has a finer label: their length is 0.
    ...secrets.map(({ from, to }) => ({
      start: from,
      end: to,
      label: "code" as const,
      longest: 0,
    })),
  ]).filter(
    ({ start, end, label }) =>
      end > start &&
      !(
        LABEL_KIND[label] === "numbers" &&
        amounts.some((amount) => amount.start <= start && end <= amount.end)
      )
  )
  return { folded, broad, exact }
}

/** Every detail of the kinds asked for, with its place in the text as given. They can overlap. */
export function privatePlaces(
  raw: string,
  options: MaskOptions
): PrivatePlace[] {
  const { folded, broad, exact } = findMarks(raw, options)
  return [
    ...broad,
    ...exact.map(({ start, end, label }) => ({
      kind: LABEL_KIND[label],
      from: start,
      to: end,
    })),
  ].flatMap(({ kind, from, to }) => {
    const { start, end } = folded.unfold(from, to)
    return end > start ? [{ kind, from: start, to: end }] : []
  })
}

/** A stretch of a text that a reader does not get. `value` stays on the Mac. */
export type PrivateStretch = {
  at: number
  kind: HiddenKind
  value: string
  /**
   * What it is, where the finder can tell and has the whole of it, so a stand-in can take its place.
   * Left out of a broader guess, such as a capitalised word that may be a name.
   */
  label?: PrivateLabel
  /** Where it stands in the text as given, when folding changed that text. */
  given?: { at: number; value: string }
}

/**
 * Finds what is hidden in a text: the one finder in eido (ADR 0023). Whether a stretch is dropped,
 * or swapped for a stand-in that can be turned back, is up to who asked. `text` is what the
 * stretches are counted in: the text with look-alike and invisible characters folded.
 */
export function findPrivate(
  raw: string,
  options: MaskOptions
): { text: string; stretches: PrivateStretch[] } {
  const { folded, broad, exact } = findMarks(raw, options)
  const { text } = folded
  const cover = new Array<HiddenKind | undefined>(text.length)
  const mark = (kind: HiddenKind, from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const held = cover[i]
      if (held === undefined || FIRST.indexOf(kind) < FIRST.indexOf(held))
        cover[i] = kind
    }
  }
  for (const { kind, from, to } of broad) mark(kind, from, to)

  // One of these is one stretch, of the first of the kinds that cover any of it.
  const labels = new Array<number>(text.length).fill(0)
  exact.forEach(({ start, end, label }, index) => {
    mark(LABEL_KIND[label], start, end)
    const kinds = new Set(cover.slice(start, end))
    const first = FIRST.find((kind) => kinds.has(kind))
    if (first !== undefined) mark(first, start, end)
    labels.fill(index + 1, start, end)
  })

  const stretches: PrivateStretch[] = []
  for (let i = 0; i < text.length;) {
    const kind = cover[i]
    let end = i + 1
    while (
      end < text.length &&
      cover[end] === kind &&
      labels[end] === labels[i]
    )
      end++
    if (kind !== undefined) {
      const label = exact[(labels[i] ?? 0) - 1]?.label
      const given = folded.unfold(i, end)
      stretches.push({
        at: i,
        kind,
        value: text.slice(i, end),
        ...(label === undefined ? {} : { label }),
        ...(text === raw
          ? {}
          : {
              given: {
                at: given.start,
                value: raw.slice(given.start, given.end),
              },
            }),
      })
    }
    i = end
  }
  return { text, stretches }
}

/** Splits a text into what a reader gets and what is hidden from it. */
export function maskText(raw: string, options: MaskOptions): AccessSegment[] {
  const { text, stretches } = findPrivate(raw, options)
  const out: AccessSegment[] = []
  let at = 0
  for (const stretch of stretches) {
    if (stretch.at > at) out.push({ text: text.slice(at, stretch.at) })
    const last = out.at(-1)
    if (
      last === undefined ||
      !("hidden" in last) ||
      last.hidden !== stretch.kind
    )
      out.push({ hidden: stretch.kind })
    at = stretch.at + stretch.value.length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/** The masked text as an outside reader gets it: every hidden stretch reads the same. */
export function maskedText(segments: readonly AccessSegment[]): string {
  return segments
    .map((segment) => ("text" in segment ? segment.text : "[hidden]"))
    .join("")
    .replace(/\[hidden\](?:[ ,]{0,2}\[hidden\])+/g, "[hidden]")
}
