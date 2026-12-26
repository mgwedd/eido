// How the finder reads a text (ADR 0023): folded, so a look-alike character hides nothing, with the
// way back to the text as given, and sentence by sentence.

/** A stretch of a text. */
export type Span = { start: number; end: number }

/** Letters of the scripts that put no space between two words, or join endings to a name. */
const JOINED_SCRIPTS = [
  "Han",
  "Hira",
  "Kana",
  "Hang",
  "Thai",
  "Laoo",
  "Khmr",
  "Mymr",
]
  .map((script) => `\\p{scx=${script}}`)
  .join("")
const JOINED_LETTER = new RegExp(`[${JOINED_SCRIPTS}]`, "u")

/**
 * The pattern of a word that stands on its own: not inside a longer one, where its script or the
 * one beside it has spaces to tell. `word` is the text that `pattern` finds. With `digits` those can
 * stand against it, "dana7731", unless it is a number there itself.
 */
export function onItsOwn(
  word: string,
  pattern: string,
  { digits = false }: { digits?: boolean } = {}
): string {
  const letters = [...word]
  const joins = (letter = "") => JOINED_LETTER.test(letter)
  const other = (letter = "") =>
    `(?![${JOINED_SCRIPTS}])[\\p{L}${digits && !/\p{N}/u.test(letter) ? "" : "\\p{N}"}]`
  const [first, last] = [letters[0], letters.at(-1)]
  const before = joins(first) ? "" : `(?<!${other(first)})`
  return `${before}${pattern}${joins(last) ? "" : `(?!${other(last)})`}`
}

/** Every place a pattern finds. */
export const placesOf = (text: string, pattern: RegExp): Span[] =>
  [...text.matchAll(pattern)].map(({ 0: match, index }) => ({
    start: index,
    end: index + match.length,
  }))

/**
 * What Unicode says a reader never sees: soft hyphens, joiners, fillers, tags and the marks of the
 * writing direction.
 */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu

const plainDigits = new Map<string, string>()

/** The digit of another script as 0 to 9. The digits of a script stand in a row, from its zero. */
function plainDigit(digit: string): string {
  const known = plainDigits.get(digit)
  if (known !== undefined) return known
  const code = digit.codePointAt(0) ?? 0
  let zero = code
  while (code - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1)))
    zero--
  const plain = String(code - zero)
  plainDigits.set(digit, plain)
  return plain
}

/**
 * Folds look-alike characters, line breaks among them, and the digits of other scripts, and drops
 * invisible characters, so none of them hides a match.
 */
export function foldText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2028\u2029]/gu, "\n")
    .replace(/(?![0-9])\p{Nd}/gu, plainDigit)
    .replace(INVISIBLE, "")
    .replace(/(?![0-9])\p{Nd}/gu, plainDigit)
}

const CYRILLIC =
  "\u0430\u0435\u0456\u0458\u043E\u0440\u0441\u0443\u0445\u0455\u0501\u051D\u04BB\u04CF"
const LATIN = "aeijopcyxsdwhl"
const LOOK_ALIKE = new Map(
  [...CYRILLIC].flatMap((char, index) => {
    const latin = LATIN.charAt(index)
    return [
      [char, latin],
      [char.toUpperCase(), latin.toUpperCase()],
    ] as const
  })
)

/**
 * The text with Latin letters for the Cyrillic ones that look the same, in words that mix the two.
 * Every character keeps its place.
 */
export const latinLetters = (text: string): string =>
  /[\u0400-\u052F]/u.test(text)
    ? text.replace(/[A-Za-z\u0400-\u052F]+/gu, (word) =>
        /[A-Za-z]/u.test(word)
          ? word.replace(
              /[\u0400-\u052F]/gu,
              (char) => LOOK_ALIKE.get(char) ?? char
            )
          : word
      )
    : text

/**
 * The text without the accents on its letters, each in its place, so a name is found with them or
 * without.
 */
export const plainLetters = (text: string): string =>
  text.replace(
    /[\u00C0-\u024F\u0370-\u03FF\u0400-\u052F\u1E00-\u1FFF]/gu,
    (char) => {
      const plain = char.normalize("NFD").replace(/\p{M}/gu, "")
      return NO_ACCENT.get(char) ?? (plain.length === 1 ? plain : char)
    }
  )
const NO_ACCENT = new Map([
  ["\u00F8", "o"],
  ["\u00D8", "O"],
  ["\u0142", "l"],
  ["\u0141", "L"],
  ["\u0111", "d"],
  ["\u0110", "D"],
  ["\u0131", "i"],
])

/**
 * A web address without "https://", told by the path after it: x.example/reset. The name of a file
 * is none, nor that of a program: Node.js/React, com.example/x.
 */
export const BARE_LINK =
  /(?<![\p{L}\p{N}@./:_-])(?!(?:com|org|net|io)\.)(?:[a-z0-9][a-z0-9-]{0,62}\.){1,5}(?!(?:js|ts|json|txt|pdf|html?|css|csv|docx?|xlsx?|pptx?|png|jpe?g)[/:])[a-z]{2,24}(?::\d{2,5})?\/[^\s<>"']+/giu

// Characters that can melt into the one before them when a text is folded: marks, the vowels and
// final consonants of Hangul, and the halfwidth forms of both and of the voiced marks.
const JOINS = "\\p{M}\\u1160-\\u11FF\\u3131-\\u318E\\uFF9E-\\uFFDC"
const PIECE = new RegExp(`[^${JOINS}]?[${JOINS}]*`, "gu")

/** A folded text, with the way from it to the text as given and back. */
type Folded = {
  text: string
  /** The folded stretch that holds this stretch of the given text. */
  fold: (span: Span) => Span
  /** The stretch of the given text that became this stretch of the folded one. */
  unfold: (span: Span) => Span
}

export function foldKeepingPlace(raw: string): Folded {
  const whole = foldText(raw)
  if (whole === raw) {
    const same = ({ start, end }: Span) => ({ start, end })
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
    // Past the last character is the end of the other text, and before the first one its start.
    fold: ({ start, end }) => ({
      start: textStart[start] ?? text.length,
      end: textEnd[end - 1] ?? 0,
    }),
    unfold: ({ start, end }) => ({
      start: rawStart[start] ?? raw.length,
      end: rawEnd[end - 1] ?? 0,
    }),
  }
}

/**
 * The text without the signs it ends in, whichever of `signs` they are. It is read from its end, so
 * a long row of them anywhere takes one pass.
 */
export function withoutEnd(text: string, signs: string): string {
  let end = text.length
  while (end > 0 && signs.includes(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

/** An amount of money with its sign, and a month's name: what the kinds and the secrets share. */
export const MONEY =
  /(?:[$\u20AC\u00A3\u00A5\u20B9]|\b(?:usd|eur|gbp|cad|aud|us\$)\s?)\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu
export const MONTH =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"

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
