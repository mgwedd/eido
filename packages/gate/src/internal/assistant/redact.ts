import { containsAddress, normalizeText } from "../address"
import {
  CODE,
  EMAIL,
  INTERNATIONAL_PHONE,
  LINK,
  LONG_NUMBER,
  PATTERN_KINDS,
  STREET,
} from "../inference/masking"
import type { SensitivityConfig } from "../sensitivity"

// What a remote answer loses before it leaves the Mac (#1460, ADR 0018 "Amendment: redacted
// answers and mail tools"): links, mail addresses, street addresses, phone numbers, account
// numbers and codes become fixed labels. The patterns of the Lumo masking (inference/masking.ts)
// come first; the ones below cover forms that masking leaves. Names and subjects are kept, which
// is the owner's choice. `detailLeft` then looks again, more loosely, for a detail in a form no
// label covers ("five five five", "example dot com"); its caller withholds the whole answer.

export const LABELS = {
  LINK: "[link]",
  EMAIL: "[email]",
  ADDRESS: "[address]",
  PHONE: "[phone]",
  CODE: "[code]",
  NUMBER: "[number]",
} as const

const ANY_LABEL = /\[(?:link|email|address|phone|code|number)\]/g

const COMMON_TLD = "com|org|net|edu|gov|info|biz|io|app|dev"
/** Any scheme with `://`, and the schemes that carry an address or number without it. */
const OTHER_LINK =
  /(?<![\p{L}\p{N}])(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|facetime|data|javascript):)[^\s<>"']+/giu
const IP_ADDRESS = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.]*\d)(?:[/:]\S*)?/g
/** A host with no scheme ("venue.example/book"). A file name with a document extension is none. */
const HOST = new RegExp(
  String.raw`(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?!(?:pdf|docx?|xlsx?|pptx?|txt|csv|png|jpe?g|ics)(?![\p{L}\p{N}./]))(?:\p{Ll}{2,}|\p{Lu}{2,}|[Cc][Oo][Mm]|[Oo][Rr][Gg]|[Nn][Ee][Tt])(?![\p{L}\p{N}])(?::\d+)?(?:[/?#][^\s<>"']*)?`,
  "gu"
)

/** Street forms the masking does not know: more types, a lettered or trailing house number. */
const STREET_FORMS: readonly RegExp[] = [
  /(?<![\p{L}\p{N}])\d{1,6}(?:\s?[A-Za-z]|[-/]\d{1,5}[A-Za-z]?)?,?\s+(?:[\p{Lu}\d][\p{L}\d.'’-]*\s+){0,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Place|Pl|Way|Highway|Hwy|Terrace|Parkway|Pkwy|Circle|Broadway|Square|Sq|Close|Crescent|Cres|Gardens|Grove|Row|Mews|Hill|Quay|Walk|Trail|Loop|Plaza|Alley|Route)(?![\p{L}\p{N}])\.?/gu,
  /(?<![\p{L}\p{N}])[\p{L}'’-]*(?:stra(?:ß|ss)e|str\.|gasse|platz|allee|straat|gracht|laan|vägen|gatan)\s+\d{1,5}\s?[a-z]?(?![\p{L}\p{N}])/giu,
  /(?<![\p{L}\p{N}])\d{1,5}(?:\s?(?:bis|ter))?,?\s+(?:(?:rue|chemin|impasse|quai|allée)\s+(?:(?:de|du|des|la|le|les)\s+)*|(?:avenue|boulevard|place)\s+(?:de|du|des)\s+(?:(?:la|le|les)\s+)?)[\p{L}'’-]+/giu,
  /(?<![\p{L}\p{N}])(?:[Cc]alle|[Aa]venida|[Cc]arrer|[Vv]iale|[Pp]iazza|[Cc]orso|[Rr]ua|Via|Plaza)\s+(?:(?:del?|della|dei|da|do|las?|los|el|\p{Lu}[\p{L}'’.-]*)\s+){1,4}\d{1,5}(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}])p\.?\s?o\.?\s?box\s+\d+/giu,
  // Postcodes: United Kingdom, Canada.
  /(?<![\p{L}\p{N}])[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}])[A-Z]\d[A-Z]\s?\d[A-Z]\d(?![\p{L}\p{N}])/gu,
]

const IBAN =
  /(?<![\p{L}\p{N}])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,3})?(?![\p{L}\p{N}])/gu
const SORT_CODE = /(?<![\d-])\d{2}([- ])\d{2}\1\d{2}(?![\d-])/g
/** A word for a secret, then its value: any word after "is" or ":", else one with a digit. */
const SECRET =
  /(?<![\p{L}\p{N}])((?:pass\s?codes?|pass\s?words?|pass\s?phrases?|codes?|pins?|otp|tokens?)(?:\s+(?:is|was)(?![\p{L}])\s*[:=]?|\s*[:=#])\s*["'“‘*`]*)([^\s"'”’*`[\]]{3,})/giu
const SECRET_NUMBER =
  /(?<![\p{L}\p{N}])((?:pass\s?codes?|pass\s?words?|codes?|pins?|otp|tokens?)\s+(?:number\s+|no\.?\s+)?["'“‘*`]*)((?=[\p{L}-]*\d)[\p{L}\d-]{3,}|\d(?:[ -]?\d){2,})/giu
/** A word for an account, then the few digits that name it ("card ending in 4242"). */
const ACCOUNT_NUMBER =
  /(?<![\p{L}\p{N}])((?:accounts?|acct|a\/c|cards?|iban|policy|passport|licen[cs]e|member(?:ship)?|reference|ref)\.?(?:\s+(?:numbers?|no\.?|is|was|(?:ending|ends)(?:\s+(?:in|with))?)(?![\p{L}])|\s*[:=#*])*\s*)((?=[\p{L}-]*\d)[\p{L}\d-]{3,}(?:[ -]\d+)*)/giu
/** Letters and digits in one word, in any case; the masking's CODE knows capitals only. */
const MIXED =
  /(?<![\p{L}\p{N}_])(?=[\p{L}_]*\d)(?=[\d_]*\p{L})[\p{L}\d_]{6,}(?![\p{L}\p{N}_])/gu
/** LONG_NUMBER with an underscore or a letter against it. */
const DIGIT_RUN = /\d{5,}/g
const DIGIT_GROUPS = /\(?\d(?:[ \t().\-–—/_]{0,3}\d){6,}/g

const YEAR = String.raw`(?:19|20)\d{2}`
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`
const MONTH = String.raw`(?:0?[1-9]|1[0-2])`
/** Dates, years, times and amounts: digits an answer needs and that name no one. */
const PLAIN_DIGITS = new RegExp(
  [
    // Not part of a longer dotted, dashed or slashed run, which is how phone numbers are written.
    String.raw`(?<!\d[-./]?)(?:${YEAR}([-/.])${MONTH}\1${DAY}|${DAY}([-/.])(?:${MONTH}|${DAY})\2(?:${YEAR}|\d{2})|${YEAR}\s?[-–—/]\s?${YEAR})(?![-./]?\d)`,
    String.raw`(?<!\d:?)\d{1,2}:[0-5]\d(?::[0-5]\d)?(?!:?\d)`,
    String.raw`(?<!\d,?)\d{1,3}(?:,\d{3}){1,2}(?:\.\d{1,2})?(?!,?\d)`,
  ].join("|"),
  "g"
)
const digitCount = (text: string): number =>
  text.replace(/[^\p{Nd}]/gu, "").length

/** The text without its dates, years, times and amounts. */
const withoutPlainDigits = (text: string): string =>
  text.replace(PLAIN_DIGITS, " ~ ")

/**
 * The text as the checks and the remote client read it: folded (address.ts), with every other
 * character that shows nothing or reorders what is shown removed, and one kind of line break.
 */
export function cleanText(text: string): string {
  return normalizeText(text)
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, "\n")
    .replace(/[^\P{C}\n\t]|\p{Default_Ignorable_Code_Point}/gu, "")
}

function replaceAll(text: string, pattern: RegExp, label: string): string {
  return text.replace(pattern, (match) => (match === "" ? "" : label))
}

/** Links and mail addresses, which go first: other details can sit inside them. */
function redactReachable(text: string): string {
  let out = text
  for (const pattern of [LINK, OTHER_LINK])
    out = replaceAll(out, pattern, LABELS.LINK)
  return replaceAll(out, EMAIL, LABELS.EMAIL)
}

function redactRest(text: string, sensitivity: SensitivityConfig): string {
  let out = text
  for (const pattern of [IP_ADDRESS, HOST])
    out = replaceAll(out, pattern, LABELS.LINK)
  for (const pattern of [STREET, ...STREET_FORMS])
    out = replaceAll(out, pattern, LABELS.ADDRESS)
  out = replaceAll(out, IBAN, LABELS.NUMBER)
  out = out.replace(SECRET, (_match, lead: string) => `${lead}${LABELS.CODE}`)
  out = out.replace(
    SECRET_NUMBER,
    (_match, lead: string) => `${lead}${LABELS.CODE}`
  )
  out = out.replace(
    ACCOUNT_NUMBER,
    (_match, lead: string) => `${lead}${LABELS.NUMBER}`
  )
  out = replaceAll(out, INTERNATIONAL_PHONE, LABELS.PHONE)
  out = out.replace(SORT_CODE, (match) =>
    withoutPlainDigits(match) === match ? LABELS.NUMBER : match
  )
  for (const [name, source] of Object.entries(sensitivity.patterns)) {
    const kind = PATTERN_KINDS[name]
    if (kind === "EMAIL" || kind === "PHONE" || kind === "NUMBER")
      out = replaceAll(out, new RegExp(source, "gi"), LABELS[kind])
  }
  out = out.replace(DIGIT_GROUPS, (match) =>
    digitCount(withoutPlainDigits(match)) >= 7 && /\D/.test(match)
      ? LABELS.PHONE
      : match
  )
  for (const pattern of [CODE, MIXED])
    out = out.replace(pattern, (match) =>
      // An ISO date is digits and dashes; only a match with a letter is a code.
      /\p{L}/u.test(match) ? LABELS.CODE : match
    )
  for (const pattern of [LONG_NUMBER, DIGIT_RUN])
    out = replaceAll(out, pattern, LABELS.NUMBER)
  return out
}

/** `text`, already cleaned, with every detail this module knows swapped for its label. */
export function redactDetails(
  text: string,
  sensitivity: SensitivityConfig
): string {
  const reachable = redactReachable(text)
  // An address in a form the label does not cover ("avery at venue.example") must stay whole, so
  // that `detailLeft` still finds it once the host alone would have become a link.
  if (containsAddress(withoutLabels(reachable))) return reachable
  return redactRest(reachable, sensitivity)
}

/** Redacted text with its labels out of the way, so that a label is never read as a detail. */
export function withoutLabels(text: string): string {
  return text.replace(ANY_LABEL, " ; ")
}

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
}
const NUMBER_WORD = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:${Object.keys(NUMBER_WORDS).join("|")})(?![\p{L}\p{N}])`,
  "giu"
)
const SPELLED_RUN = new RegExp(
  String.raw`(?:${NUMBER_WORD.source}[\s,.\-–—]*){4,}`,
  "iu"
)
const SPELLED_HOST = new RegExp(
  String.raw`[\p{L}\p{N}]\s*(?:\s\.|\sdot\s|[\[({<]\s*(?:dot|\.)\s*[\])}>])\s*(?:${COMMON_TLD})(?![\p{L}\p{N}])`,
  "iu"
)
/** Digits of any script with only short separators between them. */
const LOOSE_DIGITS = /\p{Nd}(?:[\s\p{P}\p{S}]{0,4}\p{Nd}){6,}/u
const FOREIGN_DIGITS = /(?!\d)\p{Nd}/u

/**
 * True when redacted text still holds something that reads as one of the details. It errs towards
 * finding one: a false match only withholds an answer.
 */
export function detailLeft(
  redacted: string,
  sensitivity: SensitivityConfig
): boolean {
  const text = withoutLabels(redacted)
  if (text.includes("@") || containsAddress(text)) return true
  if (redactRest(redactReachable(text), sensitivity) !== text) return true
  if (SPELLED_HOST.test(text) || SPELLED_RUN.test(text)) return true
  if (FOREIGN_DIGITS.test(text)) return true
  const digits = withoutPlainDigits(text).replace(
    NUMBER_WORD,
    (word) => NUMBER_WORDS[word.toLowerCase()] ?? word
  )
  return LOOSE_DIGITS.test(digits)
}
