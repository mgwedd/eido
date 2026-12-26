import type { AccessHide } from "../generated/types"
import { AMOUNT_RULES, DATE_RULES } from "./mask-figures"
import { ADDRESS_RULES } from "./mask-places"
import { BARE_LINK, foldText, onItsOwn, plainLetters } from "./mask-text"
import type { Span } from "./mask-text"
import { isFirstName } from "./mask-words"

// What eido can tell for what it is, with where it ends: links, addresses, phone and account
// numbers, codes, amounts, dates and the names it knows (ADR 0012, ADR 0023). The finder in mask.ts
// runs these beside its broader guesses. Only what is found here gets a label, since a stand-in such
// as PHONE_QKXWZT has to stand for one whole thing to be swapped back.

export type PrivateLabel =
  | "link"
  | "email"
  | "phone"
  | "address"
  | "number"
  | "code"
  | "name"
  | "amount"
  | "date"
  | "other"

/** What the owner hides when they hide each of these. */
export const LABEL_KIND: Readonly<Record<PrivateLabel, AccessHide>> = {
  link: "contact",
  email: "contact",
  phone: "contact",
  address: "contact",
  number: "numbers",
  code: "numbers",
  name: "people",
  amount: "amounts",
  date: "when",
  other: "sensitive",
}

// Every pattern below runs on mail anyone can send, so none may backtrack without a bound: each
// repeat is bounded, or starts only where its run starts.

type Rule = {
  label: PrivateLabel
  pattern: RegExp
  /** What a text must hold for the pattern to find anything: a quick look before a slow one. */
  needs?: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string, text: string, index: number) => boolean
  /** Looks for the next find inside this one too, where the shape may take a part of the next. */
  overlapping?: true
}

const digitCount = (text: string) => text.replace(/\D/g, "").length

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu
const EMAIL = /(?<![^\s<>()[\]"',;:&])[^\s<>()[\]"',;:&]+@[^\s<>()[\]"',;:&]+/gu
/** Taken out in this order before any other rule reads the text. */
const LINKS: readonly Rule[] = [
  { label: "link", pattern: LINK },
  { label: "email", pattern: EMAIL },
]
const INTERNATIONAL_PHONE = /\+\d[\d\s().-]{6,}\d/g
/** Capitals and digits together, as in a booking or tracking code. */
const CODE: Rule = {
  label: "code",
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
    label: "number",
    pattern:
      /(?<![\p{L}\p{N}_])[A-Z]{2}\d{2}(?:[A-Z\d]{11,30}|(?:[\s-][A-Z\d]{4})(?:[\s-](?:[A-Z]{4}[\s-])?(?=[A-Z]{0,3}\d)[A-Z\d]{4}){1,7}(?:[\s-](?=[A-Z]{0,2}\d)[A-Z\d]{1,3})?)(?![\p{L}\p{N}_])/giu,
    accept: (match) =>
      digitCount(match) >= 8 && match.replace(/[\s-]/g, "").length >= 15,
  },
  // A card number without gaps, and any longer run of digits.
  { label: "number", pattern: /\d{13,}/g },
  // The 4-6-5 and 4-6-4 groups some cards use.
  {
    label: "number",
    pattern: new RegExp(`(?<!\\d)\\d{4}${GAP}\\d{6}${GAP}\\d{4,5}(?!\\d)`, "g"),
  },
]

/** A card number in groups of four, but not a list of years. */
const CARD_GROUPS: Rule = {
  label: "number",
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
  label: "phone",
  overlapping: true,
  pattern:
    /(?<!\d)(?:\d{1,3}[ \u00a0.-]{0,2})?\(?\d{3}\)?[ \u00a0.-]{0,2}\d{3}[ \u00a0.-]?\d{4}(?!\d)/g,
}

const NATIONAL_PHONES: readonly Rule[] = [
  // The 00 form of an international number.
  {
    label: "phone",
    pattern:
      /(?<!\d)00[1-9](?:[ \u00a0\u202f().\u2010-\u2015-]{0,3}\d){7,13}(?!\d)/g,
  },
  // A leading 0 and 9 to 15 digits in any grouping, but not a date before another number, from its
  // start (05.07.2027 1030) or from its middle, and not the zeros of a large round number.
  {
    label: "phone",
    overlapping: true,
    pattern:
      /(?<!\d|(?:19|20)\d{2}[./-](?:\d{2}[./-])?|\d[./-](?=\d{2}[./-](?:19|20)\d{2}(?!\d)))(?!\d{2}([./-])\d{1,2}\1(?:19|20)?\d{2}(?!\d|\1\d))\(?0(?!00)\d(?:[ \u00a0\u202f().\u2010-\u2015-]{0,3}\d){7,13}(?<=\d{2})(?!\d)/g,
  },
  // Three groups of three.
  {
    label: "phone",
    pattern:
      /(?<!\d)\(\d{3}\)[ \u00a0.-]{0,2}\d{3}[ \u00a0.-]?\d{3}(?!\d)|(?<!\d)\d{3}([ \u00a0-])\d{3}\1(?!000)\d{3}(?!\d)/g,
  },
  // Shared-cost numbers such as 1300 555 010.
  { label: "phone", pattern: /(?<!\d)1[38]00([ -])\d{3}\1\d{3}(?!\d)/g },
]

/** 555-0100. */
const LOCAL_PHONE: Rule = {
  label: "phone",
  pattern: /(?<![\d-])\d{3}-\d{4}(?![\d-])/g,
}

const ACCOUNT_GROUPS: readonly Rule[] = [
  // A sort code. Its shape is also a short date's; a leaked account costs more than a hidden date.
  { label: "number", pattern: /(?<!\d-?)\d{2}-\d{2}-\d{2}(?!\d)/g },
  // Three or more groups joined by hyphens, 8 digits or more, that are not a date with its year.
  {
    label: "number",
    pattern:
      /(?<!\d-?)(?!(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?![\d-])|\d{1,2}-\d{1,2}-(?:19|20)\d{2}(?![\d-]))\d{1,12}(?:-\d{1,12}){2,}/g,
    accept: (match) => digitCount(match) >= 8,
  },
  // The 3-2-4 groups of a US social security number, with spaces.
  { label: "number", pattern: /(?<!\d)\d{3} \d{2} \d{4}(?!\d)/g },
  // Digits in spaced groups that the text itself calls an account or a sort code.
  {
    label: "number",
    pattern:
      /(?<=\b(?:account|acct|a\/c|sort[ -]?code)(?: (?:number|no|num))?(?: is)?[\s.:#]{1,3})\d(?:[ -]?\d){5,19}(?!\d)/gi,
  },
]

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

export const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Lower case for looking up plain letters; the "iu" flags also match a long s with an s. */
export const foldCase = (text: string) =>
  text.toLowerCase().replaceAll("\u017F", "s").replaceAll("\u212A", "k")
const PLAIN = /^[\x20-\x7e]*$/

/**
 * The words of a name, without accents (`plainLetters`). Each has a letter or a digit: one of signs
 * alone could also be what stands between two words, and a search would try every way to split them.
 */
const allWords = (name: string): string[] =>
  plainLetters(foldText(name))
    .split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
const longEnough = (word: string) => [...word].length >= 2

/** The words of a name that are long enough to look for, without accents (`plainLetters`). */
export const nameWords = (name: string): string[] =>
  allWords(name).filter(longEnough)

/** Whether a text in lower case (`foldCase`) may hold these words, so a pattern is worth building. */
export const mayHold = (folded: string, words: readonly string[]): boolean =>
  words.every((word) => !PLAIN.test(word) || folded.includes(foldCase(word)))

/** The body as words of their own. `word` is the text that it finds. */
const whole = (word: string, body: string, flags: string) =>
  new RegExp(onItsOwn(word, body), flags)

/**
 * What may stand between the words of a name: in the name of a file "_" does, as a space does. Run
 * together, two short ones can make a word.
 */
const nameGap = (words: readonly string[]): string =>
  `[\\s,._-]${words.join("").length < 6 ? "+" : "*"}`

/**
 * A whole name in any case, also run together, with its initials or without them, or undefined when
 * it holds no word long enough to look for. It is looked for in a text without accents.
 */
export function fullName(name: string): RegExp | undefined {
  const parts = allWords(name)
  const first = parts.findIndex(longEnough)
  const gap = nameGap(parts.filter(longEnough))
  return first === -1
    ? undefined
    : whole(
        parts.filter(longEnough).join(" "),
        parts
          .map((part, i) => {
            const word = escapeRegex(part)
            if (i < first) return `(?:${word}${gap})?`
            if (i === first) return word
            return longEnough(part) ? `${gap}${word}` : `(?:${gap}${word})?`
          })
          .join(""),
        "giu"
      )
}

/**
 * The patterns that find one person's name: the full name in any case, also run together, what
 * someone of that name goes by online ("@danaw"), then each part of it where it is written as a name
 * (capitalised or in capitals), so "Will" is masked and "will" is not. A first name that is no
 * other word counts in any case. `text` is without accents (`plainLetters`), as the words are. Only
 * patterns whose words the text holds are built: a request may name hundreds of people, and each
 * pattern reads the whole text.
 */
function namePatterns(name: string, text: string, folded: string): RegExp[] {
  const parts = nameWords(name)
  if (parts.length === 0) return []
  // The sender of a text can be known by a number alone, and the plus sign is a part of that.
  if (/^\+\d{7,15}$/.test(name))
    return folded.includes(name.slice(1))
      ? [whole(name.slice(1), `\\+?${name.slice(1)}`, "gu")]
      : []
  const full = mayHold(folded, parts) ? [fullName(name) ?? []].flat() : []
  const first = parts[0] ?? ""
  const last = parts.at(-1) ?? ""
  const online =
    parts.length > 1 && text.includes("@")
      ? [
          [first, last.charAt(0)],
          [first.charAt(0), last],
        ]
          .filter((words) => mayHold(folded, words))
          .map((words) =>
            whole(
              words.join(""),
              `(?<=@)${words.map(escapeRegex).join("[._-]?")}`,
              "giu"
            )
          )
      : []
  const single = parts
    .filter((part) => !COMMON.has(part.toLowerCase()))
    .flatMap((part) => {
      if (isFirstName(part))
        return mayHold(folded, [part])
          ? [whole(part, `${escapeRegex(part)}s?`, "giu")]
          : []
      const [first = "", ...rest] = [...part]
      const tail = rest.join("")
      const forms = new Set([
        first.toUpperCase() + tail,
        first.toUpperCase() + tail.toLowerCase(),
        part.toUpperCase(),
      ])
      return [...forms]
        .filter((form) => text.includes(form))
        .map((form) => whole(form, escapeRegex(form), "gu"))
    })
  return parts.length === 1 ? single : [...full, ...online, ...single]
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
function wholeRun(text: string, start: number, end: number): Span {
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

/** A find: where it stands, and how long the longest single match in it was, which names it. */
export type Found = Span & { label: PrivateLabel; longest: number }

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
  { label, pattern, needs, accept, overlapping }: Rule
): Found[] {
  if (needs?.test(text) === false) return []
  const widen = label !== "name" && label !== "link" && label !== "email"
  const spans: Found[] = []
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
    spans.push({ ...whole, label, longest: match.length })
  }
  return spans
}

/** Spans in order, with those that overlap made one, named after the longest find in it. */
export function joined(spans: readonly Found[]): Found[] {
  const out: Found[] = []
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
      label: named.label,
      longest: named.longest,
    }
  }
  return out
}

// An address written out: dana [at] greenhouse [dot] example, dana at greenhouse dot com, dana @ greenhouse . example.
const HOST_WORD = String.raw`[\p{L}\p{N}][\p{L}\p{N}_-]{0,62}`
/** A host with its own dots, where a bracket already says that this is an address. */
const HOST = String.raw`[\p{L}\p{N}_.-]{0,99}[\p{L}\p{N}]`
const SENDER = String.raw`[\p{L}\p{N}._%+-]{1,64}`
const BRACKET_AT = String.raw`[\[({<]\s*at\s*[\])}>]`
const BRACKET_DOT = String.raw`\s*[\[({<]\s*dot\s*[\])}>]\s*`
const DOT = String.raw`(?:\s*\.\s*|\s+dot\s+|${BRACKET_DOT})`
// A spelled-out at is common English ("lunch at noon"), so there the dot must be tight or spelled
// out, and after a tight one the last word must start with a letter, as a top-level domain does
// ("at 3.30" is a time).
const SPELLED_DOT = String.raw`(?:\s+dot\s+|${BRACKET_DOT})`
const TIGHT_DOT = String.raw`(?:\.|${SPELLED_DOT})`
const LAST_WORD = String.raw`\p{L}[\p{L}\p{N}-]{0,62}`
const WRITTEN_OUT: readonly (Rule & { needs: RegExp })[] = [
  {
    label: "email",
    needs: new RegExp(BRACKET_AT, "iu"),
    pattern: new RegExp(
      String.raw`${SENDER}\s*${BRACKET_AT}\s*${HOST}(?:${DOT}${HOST}){0,4}`,
      "giu"
    ),
  },
  {
    label: "email",
    needs: /\sat\s/iu,
    pattern: new RegExp(
      String.raw`${SENDER}\s+at\s+${HOST_WORD}(?:${TIGHT_DOT}${HOST_WORD}){0,4}(?:\.${LAST_WORD}|${SPELLED_DOT}${HOST_WORD})`,
      "giu"
    ),
  },
  {
    label: "email",
    needs: /@/u,
    pattern: new RegExp(
      String.raw`${SENDER}\s*@\s*${HOST_WORD}(?:${DOT}${HOST_WORD}){0,4}${DOT}${LAST_WORD}`,
      "giu"
    ),
  },
]
const ADDRESS_SIGNS: readonly RegExp[] = [
  // user@host, with a dot in the host or not.
  /[\p{L}\p{N}._%+-]@[\p{L}\p{N}[]/gu,
  // Letters spaced out on either side of the @: "a v e r y @ x", "x @ e x a m p l e".
  /(?:[\p{L}\p{N}]\s){2}@|@\s?(?:[\p{L}\p{N}]\s){2}/gu,
]

/** Whether a folded text holds something that reads as a mail address, in any of those forms. */
export const readsAsAddress = (text: string): boolean =>
  WRITTEN_OUT.some(
    ({ needs, pattern }) => needs.test(text) && text.search(pattern) !== -1
  ) || ADDRESS_SIGNS.some((pattern) => text.search(pattern) !== -1)

/** These may hold a link or an address, so they read the text with nothing taken out. */
const AROUND_LINKS: readonly Rule[] = [
  ...WRITTEN_OUT,
  ...ADDRESS_RULES,
  { label: "link", pattern: BARE_LINK },
]

/** The label for a pattern of the owner's sensitivity config, by the names the shipped one uses. */
const PATTERN_LABELS: Readonly<Record<string, PrivateLabel>> = {
  email: "email",
  phone: "phone",
  longDigits: "number",
}

function ownRules(patterns: Readonly<Record<string, string>>): Rule[] {
  return Object.entries(patterns).flatMap(([name, source]) => {
    try {
      const pattern = new RegExp(source, "gi")
      return [{ label: PATTERN_LABELS[name] ?? "other", pattern }]
    } catch {
      // The sensitivity check ignores a malformed pattern the same way.
      return []
    }
  })
}

const RULES: readonly Rule[] = [
  ...DATE_RULES,
  ...AMOUNT_RULES,
  ...ACCOUNT_NUMBERS,
  { label: "phone", pattern: INTERNATIONAL_PHONE },
  AREA_PHONE,
  CARD_GROUPS,
  ...NATIONAL_PHONES,
  ...ACCOUNT_GROUPS,
]
const LAST_RULES: readonly Rule[] = [
  LOCAL_PHONE,
  CODE,
  { label: "number", pattern: LONG_NUMBER },
]

function blanked(text: string, found: readonly Found[]): string {
  let out = ""
  let read = 0
  for (const { start, end } of found) {
    out += text.slice(read, start) + "<".repeat(end - start)
    read = end
  }
  return out + text.slice(read)
}

/**
 * Builds the finder for one item. Every rule reads the same text, and what overlaps goes under one
 * label (`joined`), so no rule can uncover a part of what another one hides, in whatever order they
 * stand. Links and mail addresses are taken out before that: a number must not start inside one
 * and leave the end of the next number readable.
 */
export function exactFinder(options: {
  /** The kinds to look for; a link is still taken out of the way of the others. */
  hide: ReadonlySet<AccessHide>
  names: readonly string[]
  /** The owner's own patterns, by name. */
  patterns: Readonly<Record<string, string>>
}): (text: string) => Found[] {
  const wanted = ({ label }: Rule): boolean =>
    options.hide.has(LABEL_KIND[label])
  const around = AROUND_LINKS.filter(wanted)
  const before = RULES.filter(wanted)
  const after = [...ownRules(options.patterns), ...LAST_RULES].filter(wanted)
  const names = options.hide.has("people")
    ? [...options.names].sort((a, b) => b.length - a.length)
    : []
  return (text) => {
    const plain = names.length === 0 ? text : plainLetters(text)
    const folded = foldCase(plain)
    const people = new Map(
      names
        .flatMap((name) => namePatterns(name, plain, folded))
        .map((pattern) => [String(pattern), pattern])
    )
    let found: Found[] = []
    let rest = text
    for (const rule of LINKS) {
      const links = spansOf(rest, rule)
      rest = blanked(rest, links)
      if (wanted(rule)) found = found.concat(links)
    }
    const plainRest = names.length === 0 ? rest : plainLetters(rest)
    return found.concat(
      around.flatMap((rule) => spansOf(text, rule)),
      [...people.values()].flatMap((pattern) =>
        spansOf(plainRest, { label: "name", pattern })
      ),
      [...before, ...after].flatMap((rule) => spansOf(rest, rule))
    )
  }
}
