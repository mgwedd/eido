import type { AccessItemView } from "./view"

// What a reader's search finds (ADR 0023). An item found by a word the reader is not given would
// tell them that the word is there, so a search is matched against the view of the item they get and
// nothing else. Core uses the same matcher to find candidates, so the two cannot disagree.

/** Lowercase, strip diacritics. Mirrors the FTS5 unicode61 tokenizer closely enough for term matching. */
export function normalize(input: string): string {
  return input.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
}

/** Split user input or document text into normalized alphanumeric terms. */
export function tokenize(input: string): string[] {
  return normalize(input).match(/[\p{L}\p{N}]+/gu) ?? []
}

/** True when a and b are within Damerau-Levenshtein distance 1 (optimal string alignment). */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  while (i < la && i < lb && a[i] === b[i]) i++
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true // substitution
    // adjacent transposition
    return (
      a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2)
    )
  }
  const [longer, shorter] = la > lb ? [a, b] : [b, a]
  return longer.slice(i + 1) === shorter.slice(i) // insertion or deletion
}

const SOUNDEX_CODES: Record<string, string> = {
  b: "1",
  f: "1",
  p: "1",
  v: "1",
  c: "2",
  g: "2",
  j: "2",
  k: "2",
  q: "2",
  s: "2",
  x: "2",
  z: "2",
  d: "3",
  t: "3",
  l: "4",
  m: "5",
  n: "5",
  r: "6",
}

/** American Soundex of one word; null when it has no ASCII letters. */
export function soundex(word: string): string | null {
  const letters = normalize(word).replace(/[^a-z]/g, "")
  const first = letters[0]
  if (first === undefined) return null
  let out = first.toUpperCase()
  let prev = SOUNDEX_CODES[first] ?? ""
  for (const ch of letters.slice(1)) {
    const code = SOUNDEX_CODES[ch] ?? ""
    if (code !== "" && code !== prev) out += code
    // h and w do not separate equal codes; vowels do
    if (ch !== "h" && ch !== "w") prev = code
    if (out.length === 4) break
  }
  return out.padEnd(4, "0")
}

/** Articles, prepositions and request filler that carry no match in a search or a request. */
export const COMMON_STOP_WORDS =
  "a an and are as at be but by for from has have i if in into is it its me my of on or our so " +
  "that the their then there these this those to up us was we were what when which who will with " +
  "you your please can could would should do does did not no yes all any some"

const NO_SEARCH = new Set(
  `${COMMON_STOP_WORDS} find show get look see tell give list about latest recent last new newest anything something email emails mail mails message messages text texts file files document documents transaction transactions`.split(
    " "
  )
)

/** The words of a search that are looked up. */
const MOST_WORDS = 8

/** What a search looks for: its own words, without those every request holds. Empty finds anything. */
export const searchWords = (about: string | undefined): string[] =>
  [...new Set(tokenize(about ?? ""))]
    .filter((word) => !NO_SEARCH.has(word))
    .slice(0, MOST_WORDS)

/** The shortest word that may be spelled one letter off. */
export const SPELLED_FROM = 4

const spelledAs = (word: string, token: string): boolean =>
  token === word || (word.length >= SPELLED_FROM && withinOneEdit(word, token))

const soundOf = (word: string): string | null =>
  /\d/u.test(word) ? null : soundex(word)

/**
 * How many of the words a text holds, allowing for one wrong letter in a longer one. Only a name is
 * also matched by its sound: nobody is sure how another person's is spelled.
 */
export function wordsHeld(
  words: readonly string[],
  { text, names = "" }: { text: string; names?: string }
): number {
  const named = tokenize(names)
  const tokens = [...named, ...tokenize(text)]
  return words.filter((word) => {
    if (tokens.some((token) => spelledAs(word, token))) return true
    const sound = soundOf(word)
    return sound !== null && named.some((token) => soundex(token) === sound)
  }).length
}

/** How many of the words a reader's own view of an item holds. What is hidden in it holds none. */
export function viewHolds(
  view: AccessItemView,
  words: readonly string[]
): number {
  const plain = (segments: AccessItemView["who"]) =>
    (segments ?? [])
      .map((segment) => ("text" in segment ? segment.text : "\n"))
      .join("")
  return wordsHeld(words, {
    names: plain(view.who),
    text: `${plain(view.about)}\n${plain(view.text)}`,
  })
}
