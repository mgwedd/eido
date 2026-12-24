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

/** Folds look-alike characters and drops invisible ones, so neither hides a match. */
export function foldText(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "")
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
  const ends = /(?:[.!?]+["')\]]*\s+|\n+)/g
  let start = 0
  for (const end of text.matchAll(ends)) {
    const stop = end.index + end[0].length
    if (
      /\b(?:Dr|Mr|Mrs|Ms|Prof|St|No|vs|e\.g|i\.e)$/i.test(
        text.slice(start, end.index)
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

/** Whether the text is about one of the owner's sensitive subjects. */
export function sensitiveText(
  text: string,
  terms: MaskOptions["terms"]
): boolean {
  // Dropping an invisible character can join a word to the next one, so both are read.
  const forms = new Set([text, foldText(text)])
  return Object.values(terms).some((list) =>
    list.some((term) => {
      if (term.trim() === "") return false
      // Beside a letter of another script a word still stands alone, so \b counts too.
      const word = new RegExp(
        `(?:(?<![\\p{L}\\p{N}])|\\b)${escape(term.trim())}(?:(?![\\p{L}\\p{N}])|\\b)`,
        "iu"
      )
      return [...forms].some((form) => word.test(form))
    })
  )
}

const SECRET_WORD =
  /\b(?:pass ?(?:word|code|phrase)|pwd|pin|cvv|cvc|otp|codes?|log(?:ging|ged)?[- ]?in|sign(?:ing|ed)?[- ]?in|one[- ]time|2fa|verif\w{1,12}|token|secret|api key|(?:recovery|seed) (?:key|phrase|words?)|combination|lock ?box|door code|gate code)\b/iu
/** A value a secret word points at: digits, spaced or not, or a word with a digit in it. */
const SECRET_VALUE =
  /(?<![\p{L}\p{N}])(?=[^\s]{0,40}\d)[^\s,;()"]{4,60}|\b\d(?:[ -]?\d){3,11}\b/gu
const SECRET_SAID =
  /\b(?:pass ?(?:word|code|phrase)|pwd|pin|secret|token|recovery key)\b(?:\s+(?:for|to)\s+[^\n:=]{1,40}?)?\s*(?:is|are|was|:|=|-|\u2013|\u2014)+\s*["'\u201C]?([^\s"'\u201D]{3,80})/giu

/** What stands after these is the secret whole, spaces and all. */
const SECRET_REST: readonly RegExp[] = [
  /\b(?:pass ?(?:word|phrase)|passwd|pwd|pw|(?:recovery|seed) (?:key|phrase|words?))\b[^\n:=]{0,40}[:=][ \t]*([^\n]{3,300})/giu,
  /\bpass[ \t]*[:=][ \t]*([^\n]{3,300})/giu,
  /\b(?:pass ?(?:word|code|phrase)|pwd|pin)\b[^\n"\u201C]{0,40}["\u201C]([^"\u201D\n]{3,80})/giu,
  // A code of letters alone, which only its capitals tell from a word.
  /\b[Cc](?:ode|ODE)s?\b[ \t]*(?:is|are|:|=|-)+\s*([A-Z0-9][A-Z0-9-]{3,30})\b/gu,
]
const PASSWORD_WORD =
  /\b(?:pass ?(?:word|code|phrase)s?|passwd|pwd|pin|(?:recovery|seed) (?:key|phrase|words?)|log[- ]?in|combination)\b/iu

const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{3,40}-----[\s\S]{0,8000}?(?:-----END [A-Z ]{3,40}-----|$)/g,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9.]{12,}/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
  // A link that carries a long random part signs someone in or resets something.
  /\bhttps?:\/\/[^\s<>"']*(?=[^\s<>"'/?&=]*\d)[A-Za-z0-9_-]{16,}[^\s<>"']*/gi,
]

const NUMBERS: readonly RegExp[] = [
  /\b(?:account|acct|card|policy|case|booking|order|invoice|reference|ref|confirmation|member|membership|routing|iban|passport|licen[cs]e|vin|tracking|ending(?: in)?)\b(?:\s+(?:number|no\.?|id|code|ending(?: in)?|#))?\s*[:#]?\s*[A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}(?:[ ][A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}){0,8}/giu,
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
const AMOUNTS: readonly RegExp[] = [
  /(?:[$\u20AC\u00A3\u00A5\u20B9]|\b(?:usd|eur|gbp|cad|aud|us\$)\s?)\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu,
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
    `\\b(?:${MONTH})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTH})\\b(?:,?\\s+\\d{4})?|\\b(?:${MONTH})\\s+\\d{4}\\b`,
    "giu"
  ),
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]{4,12}(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g,
  /\b\d{1,2}(?::\d{2}){1,2}\s?(?:[ap]\.?m\.?)?|\b\d{1,2}\s?[ap]\.?m\b\.?/giu,
  /\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last)\s+(?:week(?:end)?|month|year|morning|afternoon|evening|spring|summer|fall|autumn|winter))\b/giu,
  /(?<=\b(?:in|at|near|from|to|outside|behind)\s)\p{Lu}[\p{L}'\u2019-]+(?:\s+\p{Lu}[\p{L}'\u2019-]+){0,3}/gu,
]

// Day and month names are not people, apart from the few that also are (April, May, June, August).
const NOT_NAMES =
  "Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday|January|February|March|July|September|October|November|December"
// Bounded, since a run of capitals and hyphens can start a word at each of them.
const WORD = `(?!(?:${NOT_NAMES})s?\\b)\\p{Lu}[\\p{L}\\p{M}'\\u2019-]{1,60}`
const PEOPLE: readonly RegExp[] = [
  new RegExp(
    `\\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|Rev|Judge|Officer|Aunt|Uncle)\\.?\\s+${WORD}(?:\\s+${WORD}){0,2}`,
    "gu"
  ),
  /\b(?:mom|mum|mother|dad|father|wife|husband|partner|sister|brother|son|daughter|girlfriend|boyfriend|grandma|grandpa)\b/giu,
  // Two or three capitalised words together, or one that does not start a sentence.
  new RegExp(`${WORD}(?:\\s+(?:de|la|van|von|der|of)?\\s?${WORD}){1,2}`, "gu"),
  new RegExp(`(?<=[\\p{Ll}\\d,;:&]\\s)${WORD}`, "gu"),
  // A name alone on a line, as a greeting or a signature.
  new RegExp(`(?<=^|\\n)\\s{0,8}${WORD}\\s*,?\\s*(?=\\n|$)`, "gu"),
]

/** Only for words the text holds: an item may name hundreds of people. */
function nameParts(names: readonly string[], text: string): RegExp[] {
  const folded = foldCase(text)
  const forms = names.flatMap((name) => {
    const whole = foldText(name).trim()
    const parts = whole
      .split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
      .filter((part) => [...part].length >= 2)
    // As it is written too: an initial or an emoji in it would tell as much as the rest.
    return [whole.replace(/\s+/gu, " "), parts.join(" "), ...parts]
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

/** What mail about a password says of it ("your password was changed") without giving one. */
const NOT_A_PASSWORD =
  /^(?:about|again|also|already|always|an|any|being|changed|correct|created|due|encrypted|expired|expiring|for|going|hidden|incorrect|invalid|just|kept|long|lost|missing|needed|never|no|not|now|ok|okay|only|out|please|private|protected|recently|removed|required|reset|safe|same|secret|secure|sent|set|still|stolen|stored|strong|successfully|temporary|that|the|too|unchanged|updated|used|valid|weak|what|wrong|your)[.!?]*$/iu
const PASSWORD_SAID = /\b(?:pass ?(?:word|code|phrase)|pwd|recovery key)\b/iu

/**
 * Whether a text holds a password someone wrote down: what the password manager advice is shown
 * for. It answers yes or no and never hands the password on. A sign-in code that a site sent is
 * not one: it is gone in minutes.
 */
export function holdsPassword(raw: string): boolean {
  return [...foldText(raw).matchAll(SECRET_SAID)].some(
    (match) =>
      PASSWORD_SAID.test(match[0]) && !NOT_A_PASSWORD.test(match[1] ?? "")
  )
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
  const folded = foldKeepingPlace(raw)
  const { text } = folded
  const cover = new Array<HiddenKind | undefined>(text.length)
  const mark = (kind: HiddenKind, from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const held = cover[i]
      if (held === undefined || FIRST.indexOf(kind) < FIRST.indexOf(held))
        cover[i] = kind
    }
  }
  const markAll = (kind: HiddenKind, patterns: readonly RegExp[]) => {
    for (const pattern of patterns)
      for (const match of text.matchAll(pattern))
        mark(kind, match.index, match.index + match[0].length)
  }

  // Secrets are labelled only where nothing else in them has a finer label: their length is 0.
  const secrets: Found[] = []
  const secret = (start: number, end: number) => {
    mark("secret", start, end)
    if (end > start) secrets.push({ start, end, label: "code", longest: 0 })
  }
  for (const pattern of SECRETS)
    for (const { 0: match, index } of text.matchAll(pattern))
      secret(index, index + match.length)
  for (const pattern of [SECRET_SAID, ...SECRET_REST])
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? ""
      const from = match.index + match[0].lastIndexOf(value)
      secret(from, from + value.length)
    }
  const under = foldText(options.under ?? "")
  const titled = SECRET_WORD.test(under)
  const parts = sentences(text)
  // Under a title such as "Wifi password", a word alone on its line is the password, and so is a
  // row of plain words that is no sentence.
  if (PASSWORD_WORD.test(under))
    for (const part of parts)
      if (
        /^\S{3,80}$|^[\p{Ll}\d-]{2,20}(?:[ ,]{1,2}[\p{Ll}\d-]{2,20}){1,29}$/u.test(
          part.text.trim()
        )
      )
        secret(part.at, part.at + part.text.trimEnd().length)
  parts.forEach((part, index) => {
    // The value often stands on the next line.
    const near =
      titled ||
      [parts[index - 1], part].some(
        (one) => one !== undefined && SECRET_WORD.test(one.text)
      )
    if (!near) return
    for (const { 0: match, index: at } of part.text.matchAll(SECRET_VALUE)) {
      if (/^[$\u20AC\u00A3]/.test(match)) continue
      // The dot after a code of digits ends the sentence.
      const length = match.length - (/^\d+\.$/.test(match) ? 1 : 0)
      secret(part.at + at, part.at + at + length)
    }
  })

  const hidden = new Set<AccessHide>(options.hide)
  if (hidden.has("sensitive"))
    for (const part of parts)
      if (sensitiveText(part.text, options.terms))
        mark("sensitive", part.at, part.at + part.text.trimEnd().length)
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
    ...secrets,
  ]).filter(
    ({ start, end, label }) =>
      end > start &&
      !(
        LABEL_KIND[label] === "numbers" &&
        amounts.some((amount) => amount.start <= start && end <= amount.end)
      )
  )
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
