import type { AccessHide } from "../generated/types"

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
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/gu
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Folds look-alike characters and drops invisible ones, so neither hides a match. */
export function foldText(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "")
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
  const folded = foldText(text)
  return Object.values(terms).some((list) =>
    list.some(
      (term) =>
        term.trim() !== "" &&
        new RegExp(
          `(?<![\\p{L}\\p{N}])${escape(term.trim())}(?![\\p{L}\\p{N}])`,
          "iu"
        ).test(folded)
    )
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
  /[^\s<>()[\]"',;:&]{1,64}@[^\s<>()[\]"',;:&]{1,253}/gu,
  /[\p{L}\p{N}._%+-]{1,64}\s*[[({]\s*at\s*[\])}]\s*[\p{L}\p{N}.-]{1,100}(?:\s*[[({]\s*dot\s*[\])}]\s*[\p{L}\p{N}-]{1,60}){0,4}/giu,
  /[\p{L}\p{N}._%+-]{1,64}\s+at\s+[\p{L}\p{N}-]{1,60}(?:\s+dot\s+[\p{L}\p{N}-]{1,60}){1,4}/giu,
  /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu,
  /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,62}){0,3}\.(?:com|org|net|io|co|us|uk|gov|edu|info|biz|app|dev|me|ai|invalid|example)\b(?:\/[^\s<>"']*)?/giu,
  /(?<![\d$\u20AC\u00A3\u00A5.,])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]?\d{3,4}(?!\d)/g,
  /(?<!\d)\d{3}[ .-]\d{4}(?!\d)/g,
  /\+\d[\d ().-]{6,20}\d/g,
  /\b\d{1,6}[A-Za-z]?\s+(?:[\p{Lu}\d][\p{L}\d.'\u2019-]*\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|terrace|parkway|pkwy|circle|square|sq)\b\.?(?:,?\s+(?:apt|apartment|unit|suite|ste|#)\.?\s*[\p{L}\d-]{1,8})?/giu,
  /\bP\.? ?O\.? Box \d{1,8}\b/giu,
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
const WORD = `(?!(?:${NOT_NAMES})s?\\b)\\p{Lu}[\\p{L}\\p{M}'\\u2019-]+`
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

function nameParts(names: readonly string[]): RegExp[] {
  return names.flatMap((name) => {
    const parts = foldText(name)
      .split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
      .filter((part) => [...part].length >= 2)
    return [...new Set([parts.join(" "), ...parts])]
      .filter((part) => part !== "")
      .map(
        (part) =>
          new RegExp(
            `(?<![\\p{L}\\p{N}])${escape(part).replaceAll(" ", "[\\s,.]+")}(?:['\\u2019]s)?(?![\\p{L}\\p{N}])`,
            "giu"
          )
      )
  })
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
  const text = foldText(raw)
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

  markAll("secret", SECRETS)
  for (const pattern of [SECRET_SAID, ...SECRET_REST])
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? ""
      const from = match.index + match[0].lastIndexOf(value)
      mark("secret", from, from + value.length)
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
        mark("secret", part.at, part.at + part.text.trimEnd().length)
  parts.forEach((part, index) => {
    // The value often stands on the next line.
    const near =
      titled ||
      [parts[index - 1], part].some(
        (one) => one !== undefined && SECRET_WORD.test(one.text)
      )
    if (!near) return
    for (const match of part.text.matchAll(SECRET_VALUE))
      if (!/^[$\u20AC\u00A3]/.test(match[0]))
        mark(
          "secret",
          part.at + match.index,
          part.at + match.index + match[0].length
        )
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
    markAll("people", [...nameParts(options.names ?? []), ...PEOPLE])

  const stretches: PrivateStretch[] = []
  for (let i = 0; i < text.length;) {
    const kind = cover[i]
    let end = i + 1
    while (end < text.length && cover[end] === kind) end++
    if (kind !== undefined)
      stretches.push({ at: i, kind, value: text.slice(i, end) })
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
