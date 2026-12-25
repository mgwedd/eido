import { privatePlaces } from "./mask"
import type { MaskedItem, MaskOptions, PrivatePlace } from "./mask"
import { isFirstName, isOrdinary } from "./mask-words"

// What only the title of a pasted text gives away: the bare number below "Your sign-in code".

const HAS_WORD = /[\p{L}\p{N}]/u
const EDGE_START = /[\p{L}\p{N}\p{Sc}+(]/u
const EDGE_END = /[\p{L}\p{N}\p{M}%)]/u

/** Cuts what is not part of the value off both ends, one character at a time. */
export function trimmed(
  raw: string,
  from: number,
  to: number
): [number, number] {
  let start = from
  let end = to
  while (start < end) {
    const first = String.fromCodePoint(raw.codePointAt(start) ?? 0)
    if (EDGE_START.test(first)) break
    start += first.length
  }
  while (end > start) {
    const pair = /[\uDC00-\uDFFF]/.test(raw.charAt(end - 1)) ? 2 : 1
    if (EDGE_END.test(raw.slice(end - pair, end))) break
    end -= pair
  }
  return [start, end]
}

/** More mails than this in one text are read as parts of the last. */
const MOST_SUBJECTS = 50
const SUBJECT = /^[ \t]*subject:([^\n]{1,300})$/gimu
const HEADER =
  /^[ \t]*(?:from|to|cc|bcc|date|sent|reply-to|importance|attachments?):/iu
/** A first line that reads as a sentence or a greeting is no title. */
const NO_TITLE = /[.!?,;]$/u

type Titled = { title: string; body: string }

/**
 * A pasted text as the mail or note it was: its title can be what says that the bare number below it
 * is a code. A mail's title is its subject line, and an older mail quoted below has its own. Any
 * other text stands under its first line, where that is short.
 */
function titled(raw: string): Titled[] {
  const text = raw.replace(/^[ \t]*(?:>[ \t]*)+/gmu, "").trim()
  const subjects = [...text.matchAll(SUBJECT)].slice(0, MOST_SUBJECTS)
  if (subjects.length === 0) {
    const end = text.indexOf("\n")
    const title = text.slice(0, Math.max(0, end)).trim()
    return title === "" || title.length > 60 || NO_TITLE.test(title)
      ? []
      : [{ title, body: text.slice(end).trim() }]
  }
  return subjects.map((match, i) => {
    const lines = text
      .slice(match.index + match[0].length, subjects[i + 1]?.index)
      .trim()
      .split("\n")
    const start = lines.findIndex((line) => !HEADER.test(line))
    return {
      title: match[1]?.trim() ?? "",
      body: start === -1 ? "" : lines.slice(start).join("\n").trim(),
    }
  })
}

const PASSWORD = /\bpass(?:word|code|phrase)\b/iu
/** Mail about a password, which more often speaks of it than gives it. */
const ABOUT_PASSWORD = /^re:|\b(?:change|reset|rotate|update|forgot|expire)/iu
const CODE_TITLE =
  /\b(?:pin|otp)$|\b(?:sign-?in|log-?in|security|verification|access|entry|door|gate|one-time|confirmation|authentication|your) (?:code|pin)\b/iu
/** Four to eight digits, in one piece or as mails set a code: "482 913". */
const DIGITS =
  /^(?:\d{4,8}|\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d{2}(?:[ -]\d{2}){2})$/u
/** A line that says that the one below it is something else. */
const OTHER_LABEL =
  /^\W*(?:user ?names?|user|account|e-?mail|flight|train|ticket|order|invoice|booking|reference|case|phone|tel|fax|mobile|copyright|date|room|zip|postcode)\b[^\d\n]{0,20}$/iu
/** Letters and digits in one word: "Maple7Lantern". */
const MIXED = /^(?=.*\d)(?=.*\p{L})\S{6,64}$/u
const LETTERS = /^\p{L}{8,64}$/u
const PHRASE = /^\p{Ll}+(?: \p{Ll}+){2,7}$/u

/**
 * The passwords and codes that only a title gives away. The finder hides every line below such a
 * title that could be one, which is right for what an assistant may read. Here a secret can't be
 * brought back, so only what the finder hides and what also stands alone on its line, as mails show
 * a code, counts; anything else keeps the kind it has without the title.
 */
export function titleSecrets(
  raw: string,
  options: MaskOptions,
  plain: readonly PrivatePlace[],
  /** Whether a word is part of a name that the Mac knows. */
  isKnownName: (word: string) => boolean
): PrivatePlace[] {
  const parts = titled(raw)
  const isPassword = parts.some(({ title }) => PASSWORD.test(title))
  const givesWords = parts.some(
    ({ title }) => PASSWORD.test(title) && !ABOUT_PASSWORD.test(title)
  )
  const isCode = isPassword || parts.some(({ title }) => CODE_TITLE.test(title))
  const bare = (text: string) => text.slice(...trimmed(text, 0, text.length))
  const titles = new Set(
    parts.flatMap(({ title, body }) =>
      PASSWORD.test(body) ? [bare(title)] : []
    )
  )
  if (!isCode && titles.size === 0) return []
  const phrases = new Set(
    parts.flatMap(({ title, body }) =>
      PASSWORD.test(title) &&
      !ABOUT_PASSWORD.test(title) &&
      PHRASE.test(body) &&
      !body.split(" ").some((word) => word.length < 4)
        ? [body]
        : []
    )
  )
  /** Whether the finder knows this place, without the title, as something else. */
  const isElse = (from: number, to: number) =>
    plain.some(
      (mark) =>
        mark.from < to &&
        mark.to > from &&
        (mark.kind === "contact" ||
          mark.kind === "amounts" ||
          mark.kind === "when" ||
          (mark.kind === "numbers" && mark.from < from))
    )
  const isName = (from: number, to: number) =>
    isKnownName(raw.slice(from, to)) ||
    isFirstName(raw.slice(from, to)) ||
    plain.some(
      (mark) => mark.kind === "people" && mark.from < to && mark.to > from
    )
  /** The lines that a password without a digit may stand on: at the top, below a greeting at most. */
  const tops = new Set(
    parts.flatMap(({ body }) =>
      body
        .split("\n")
        .map(bare)
        .filter((line) => line !== "")
        .slice(0, 2)
    )
  )
  const isAlone = (from: number, to: number) => {
    const start = raw.lastIndexOf("\n", from - 1) + 1
    const end = raw.indexOf("\n", to)
    const label = /[^\n]{0,80}$/u.exec(raw.slice(0, start).trimEnd())?.[0] ?? ""
    return (
      !HAS_WORD.test(
        raw.slice(start, from) + raw.slice(to, end === -1 ? raw.length : end)
      ) && !OTHER_LABEL.test(label)
    )
  }
  const isSecret = (from: number, to: number): boolean => {
    const value = raw.slice(from, to)
    if (titles.has(value)) return LETTERS.test(value) || /\d/u.test(value)
    if (phrases.has(value)) return true
    if (!isCode || !isAlone(from, to) || isElse(from, to)) return false
    if (DIGITS.test(value) || MIXED.test(value)) return true
    return (
      givesWords &&
      LETTERS.test(value) &&
      tops.has(value) &&
      !isName(from, to) &&
      !isOrdinary(value)
    )
  }
  const item = parts.flatMap(({ title, body }): MaskedItem => [
    { text: title },
    { text: body, under: title },
  ])
  const kept = privatePlaces(raw, { ...options, item }).filter((mark) => {
    const [from, to] = trimmed(raw, mark.from, mark.to)
    return mark.kind === "secret" && isSecret(from, to)
  })
  // A code that is said again in a sentence is the same code; "1420" may be a street number there.
  const values = new Set(
    kept
      .map(({ from, to }) => raw.slice(...trimmed(raw, from, to)))
      .filter((value) => value.length >= 6)
  )
  for (const word of raw.matchAll(/\S+/gu)) {
    const [from, to] = trimmed(raw, word.index, word.index + word[0].length)
    if (values.has(raw.slice(from, to)) && !isElse(from, to))
      kept.push({ kind: "secret", from, to })
  }
  return kept
}
