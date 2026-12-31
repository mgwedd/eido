import { looksSecret } from "./mask-secrets"
import { maskedText } from "./mask"
import type { Span } from "./mask-text"

// Where several items go to one reader together, one can say what a password is and another only
// repeat it (ADR 0023). `maskText` reads one item at a time, so this finds what one of them gives
// away in the others, however it is spaced, cased or broken there.

/** A shorter one can stand in any word or number. */
const LEAST_SIGNS = 6
/** A password of plain words is looked for only when it has this many: fewer are said by chance. */
const LEAST_WORDS = 3
/** More than this is no mail with a password in it, but one that wants to be slow to read. */
export const MOST_GIVEN = 200

/**
 * Letters and digits alone, in one case. A filler that nobody sees is a letter to Unicode, so what is
 * invisible goes by name.
 */
export const signsOf = (text: string): string =>
  text
    .normalize("NFKD")
    .toLowerCase()
    // The one letter whose small form depends on what stands beside it.
    .replaceAll("\u03C2", "\u03C3")
    .replace(/[^\p{L}\p{N}]+|\p{Default_Ignorable_Code_Point}+/gu, "")

/** One longer than this is looked for by itself: few of those fit in a text. */
const LONG_SIGNS = 24

/**
 * Finds the longest of these that starts at a place, by how they begin and how long they are, so that
 * thousands of them take no longer than a few.
 */
function longestOf(values: readonly string[]) {
  const begin = Math.min(...new Set(values.map((value) => value.length)))
  const known = new Map<string, Map<number, Set<string>>>()
  for (const value of values) {
    const key = value.slice(0, begin)
    const byLength = known.get(key) ?? new Map<number, Set<string>>()
    const same = byLength.get(value.length) ?? new Set<string>()
    known.set(key, byLength.set(value.length, same.add(value)))
  }
  return (signs: string, at: number): number => {
    let most = 0
    for (const [length, same] of known.get(signs.slice(at, at + begin)) ?? [])
      if (length > most && same.has(signs.slice(at, at + length))) most = length
    return most
  }
}

/** Where any of these stand among the signs of a text. */
function placesAmong(signs: string, values: readonly string[]): Span[] {
  const short = values.filter(
    (value) => value !== "" && value.length <= LONG_SIGNS
  )
  const places: Span[] = []
  if (short.length > 0) {
    const longest = longestOf(short)
    for (let at = 0; at < signs.length; at++) {
      const length = longest(signs, at)
      if (length > 0) places.push({ start: at, end: at + length })
    }
  }
  for (const value of values)
    if (value.length > LONG_SIGNS)
      for (
        let at = signs.indexOf(value);
        at !== -1;
        at = signs.indexOf(value, at + value.length)
      )
        places.push({ start: at, end: at + value.length })
  return places.sort((a, b) => a.start - b.start)
}

/**
 * Where any of these stand in a text, by their signs (`signsOf`), first ones first. They can overlap.
 */
export function placesOfSigns(text: string, values: readonly string[]): Span[] {
  if (values.length === 0) return []
  const places = placesAmong(signsOf(text), values)
  if (places.length === 0) return []
  // Where in the text each sign stands.
  const from: number[] = []
  const to: number[] = []
  let at = 0
  for (const one of text) {
    const { length } = signsOf(one)
    for (let i = 0; i < length; i++) {
      from.push(at)
      to.push(at + one.length)
    }
    at += one.length
  }
  return places.map(({ start, end }) => ({
    start: from[start] ?? 0,
    end: to[end - 1] ?? text.length,
  }))
}

/** Which of these passwords and codes, from `secretsOf`, are telling enough to look for elsewhere. */
export const givenAway = (secrets: readonly string[]): string[] => [
  ...new Set(
    secrets
      .filter(
        (value) =>
          looksSecret(value) || value.trim().split(/\s+/u).length >= LEAST_WORDS
      )
      .map(signsOf)
      .filter((signs) => signs.length >= LEAST_SIGNS)
  ),
]

/** The text without any of these (`givenAway`). One that holds none comes back as it was. */
export function withoutGiven(text: string, given: readonly string[]): string {
  let kept = ""
  let read = 0
  for (const { start, end } of placesOfSigns(text, given)) {
    if (start >= read)
      kept += text.slice(read, start) + maskedText([{ hidden: "secret" }])
    read = Math.max(read, end)
  }
  return kept + text.slice(read)
}
