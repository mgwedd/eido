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
const SUBJECT = /^[ \t]*\*{0,2}subject:([^\n]{1,300})$/gimu
const HEADER =
  /^[ \t]*\*{0,2}(?:from|to|cc|bcc|date|sent|reply-to|importance|attachments?):/iu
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
      title: (match[1] ?? "").replace(/^[*\s]+/u, "").trim(),
      body: start === -1 ? "" : lines.slice(start).join("\n").trim(),
    }
  })
}

const PASSWORD = /\bpass(?:word|code|phrase)\b/iu
/** Mail about passwords, which more often speaks of them than gives one. */
const ABOUT_PASSWORD = /^re:|\b(?:change|reset|rotate|update|forgot|expire)/iu
/** About passwords at large: "Password manager options" gives none. */
const NO_PASSWORD = /\bpassword (?:manager|generator|rule|polic|tip)/iu
const namesPassword = (title: string) =>
  PASSWORD.test(title) && !NO_PASSWORD.test(title)
/** What only a code for signing in is called, whoever sends it. */
const SIGN_IN_CODE =
  /\b(?:sign[ -]?in|log[ -]?in|security|verification|authentication|authorization|activation|one[ -]time|two[ -]factor|otp|[2m]fa) (?:codes?|pins?)\b/iu
const CODE_TITLE = [
  /\b(?:access|entry|door|gate|garage|alarm|lockbox|confirmation) (?:codes?|pins?)\b/iu,
  /\byour (?:[\p{L}\p{N}&'\u2019.-]{1,30} ){0,3}(?:code|pin)\b/iu,
  /\b(?:pin|otp)$/iu,
  /\b(?:PIN|OTP)\b/u,
]
/** Codes that are no secret. */
const OTHER_CODE =
  /%|\b(?:off|discount|promo\w*|coupon|voucher|gift|sale|deal|area|zip|postal|dress|source|building|tax|country|colou?r|product|tracking|error) codes?\b|\bcodes? (?:of|review)\b|\b(?:discount|coupon|voucher|% off)\b/iu
const givesCode = (title: string) =>
  SIGN_IN_CODE.test(title) ||
  (CODE_TITLE.some((form) => form.test(title)) && !OTHER_CODE.test(title))
const givesPassword = (title: string) =>
  namesPassword(title) && !ABOUT_PASSWORD.test(title)

/** Four to eight digits, in one piece or as mails set a code: "482 913", "4 8 2 9 1 3". */
const DIGITS =
  /^(?:\d{4,8}|\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d{2}(?:[ -]\d{2}){2}|\d(?: \d){3,7})$/u
/** As a machine writes a code: "GX7K-22PL". */
const SET_CODE =
  /^(?=.{5})(?=.*\d)(?=.*[A-Z])[A-Z\d]{1,8}(?:-[A-Z\d]{2,8}){0,3}$/u
/** A line that says that the one below it is something else: "Flight", "Customer number:". */
const OTHER_LABEL =
  /^\W*(?:(?:user ?names?|user|account|e-?mail|flight|train|ticket|order|invoice|booking|reference|case|phone|tel|fax|mobile|copyright|date|room|zip|postcode)\b[^\d\n]{0,20}|(?:customer|member|reservation|unit|suite|apartment|apt|address|network|ssid|model|seat|gate)(?: (?:name|id|number|no|code))?[^\p{L}\d\n,]{0,5})$/iu
const SECRET_LABEL = /(?<!\bzip )\b(?:code|pin|password|passcode)\b/iu
/** The body starts with the word for a password alone, so that one stands below it, not above. */
const LABEL_FIRST =
  /^\W*(?:the )?pass(?:word|code|phrase)[^\w\n]*\n\s*\S{6,64}[ \t]*(?:\n|$)/iu
const FILE =
  /\.(?:png|jpe?g|gif|heic|pdf|docx?|xlsx?|pptx?|csv|txt|zip|ics|html?|mov|mp4)$/iu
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
  const isPassword = parts.some(({ title }) => givesPassword(title))
  const bare = (text: string) => text.slice(...trimmed(text, 0, text.length))
  const titles = new Set(
    parts.flatMap(({ title, body }) =>
      PASSWORD.test(body) && !PASSWORD.test(title) && !LABEL_FIRST.test(body)
        ? [bare(title)]
        : []
    )
  )
  const underCode = new Set(
    parts.flatMap(({ title, body }) =>
      givesCode(title) || namesPassword(title)
        ? body
            .split("\n")
            .map(bare)
            .filter((line) => line !== "")
        : []
    )
  )
  if (underCode.size === 0 && titles.size === 0) return []
  const phrases = new Set(
    parts.flatMap(({ title, body }) => {
      const words = body.split(" ")
      return givesPassword(title) &&
        PHRASE.test(body) &&
        words.every((word) => word.length >= 4) &&
        words.filter(isOrdinary).length * 2 < words.length
        ? [body]
        : []
    })
  )
  // Read once into the places they cover, since a text can hold thousands of both.
  const isOther = new Uint8Array(raw.length)
  const inNumber = new Uint8Array(raw.length)
  const isPerson = new Uint8Array(raw.length)
  for (const { kind, from, to } of plain) {
    if (kind === "people") isPerson.fill(1, from, to)
    else if (kind === "numbers") inNumber.fill(1, from + 1, to)
    else if (kind === "contact" || kind === "amounts" || kind === "when")
      isOther.fill(1, from, to)
  }
  /**
   * Whether the finder knows this place, without the title, as something else. A number that starts
   * here is the code itself; one that started before it is longer than the code.
   */
  const isElse = (from: number, to: number) =>
    inNumber[from] === 1 || isOther.subarray(from, to).includes(1)
  const isName = (from: number, to: number) =>
    isKnownName(raw.slice(from, to)) ||
    isFirstName(raw.slice(from, to)) ||
    isPerson.subarray(from, to).includes(1)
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
    const above = raw.slice(Math.max(0, start - 200), start).trimEnd()
    const label = above.slice(above.lastIndexOf("\n") + 1)
    return (
      !HAS_WORD.test(
        raw.slice(start, from) + raw.slice(to, end === -1 ? raw.length : end)
      ) &&
      (!OTHER_LABEL.test(label) || SECRET_LABEL.test(label))
    )
  }
  const mayBeCode = (from: number, to: number) =>
    underCode.has(raw.slice(from, to)) && isAlone(from, to) && !isElse(from, to)
  const isSecret = (from: number, to: number): boolean => {
    const value = raw.slice(from, to)
    if (titles.has(value)) return LETTERS.test(value) || /\d/u.test(value)
    if (phrases.has(value)) return true
    if (!mayBeCode(from, to)) return false
    if (MIXED.test(value)) return !FILE.test(value)
    return (
      isPassword &&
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
  // Digits alone below such a title are the code, whatever the finder makes of the title.
  for (const line of raw.matchAll(/[^\n]+/gu)) {
    const [from, to] = trimmed(raw, line.index, line.index + line[0].length)
    const value = raw.slice(from, to).replace(/\s/gu, " ")
    if ((DIGITS.test(value) || SET_CODE.test(value)) && mayBeCode(from, to))
      kept.push({ kind: "secret", from, to })
  }
  // A code that is said again in a sentence is the same code; "1420" may be a street number there.
  const values = new Set(
    kept
      .map(({ from, to }) => raw.slice(...trimmed(raw, from, to)))
      .filter((value) => value.length >= 6)
  )
  const codes = new Set(
    [...values]
      .filter((value) => /^[\d\s-]+$/u.test(value))
      .map((value) => value.replace(/\D/gu, ""))
      .filter((digits) => digits.length >= 6)
  )
  for (const word of raw.matchAll(/\S+/gu)) {
    const [from, to] = trimmed(raw, word.index, word.index + word[0].length)
    if (values.has(raw.slice(from, to)) && !isElse(from, to))
      kept.push({ kind: "secret", from, to })
  }
  // "482 913" above can be "482913" or "482-913" below. Each start is read for as long as a code is.
  if (codes.size > 0)
    for (const start of raw.matchAll(/(?<![\p{L}\p{N}])\d/gu)) {
      const run = /^\d(?:(?:[^\S\n]|-)?\d){5,9}/u.exec(
        raw.slice(start.index, start.index + 20)
      )?.[0]
      for (let end = run?.length ?? 0; end >= 6; end--) {
        const to = start.index + end
        if (
          !/[\p{L}\p{N}]/u.test(raw.charAt(to)) &&
          codes.has(raw.slice(start.index, to).replace(/\D/gu, "")) &&
          !isElse(start.index, to)
        ) {
          kept.push({ kind: "secret", from: start.index, to })
          break
        }
      }
    }
  return kept
}
