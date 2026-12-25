// How the finder reads a text (ADR 0023): folded, so a look-alike character hides nothing, with the
// way back to the text as given, and sentence by sentence.

/** A stretch of a text. */
export type Span = { start: number; end: number }

/** Every place a pattern finds. */
export const placesOf = (text: string, pattern: RegExp): Span[] =>
  [...text.matchAll(pattern)].map(({ 0: match, index }) => ({
    start: index,
    end: index + match.length,
  }))

const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu

/**
 * Folds look-alike characters, line breaks among them, and drops invisible ones, so neither hides a
 * match.
 */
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
