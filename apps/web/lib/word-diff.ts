// What changed between two texts, word by word, for showing them side by side. Display only: what
// is approved is compared by hash.

export type Piece = { text: string; changed: boolean }
export type WordDiff = { before: Piece[]; after: Piece[] }

/**
 * Words and the runs of white space between them, so joining the pieces gives the text back. The
 * marks that isolate a name are no part of the word beside them.
 */
const words = (text: string): string[] =>
  text.match(/\s+|[\u2068\u2069]|[^\s\u2068\u2069]+/g) ?? []

/** Above this many word pairs the changed middle is marked whole, so odd input stays cheap. */
const MAX_PAIRS = 250_000

/** Joins neighbours that are marked alike, and marks white space between two changed words. */
function pieces(tokens: readonly string[], kept: ReadonlySet<number>): Piece[] {
  const changed = tokens.map((token, index) => {
    if (!kept.has(index)) return true
    const between =
      index > 0 && index < tokens.length - 1 && /^\s+$/.test(token)
    return between && !kept.has(index - 1) && !kept.has(index + 1)
  })
  const joined: Piece[] = []
  tokens.forEach((text, index) => {
    const mark = changed[index] ?? false
    const last = joined.at(-1)
    if (last?.changed === mark) last.text += text
    else joined.push({ text, changed: mark })
  })
  return joined
}

/** The positions of a longest common run of words of `a` and `b`, which may have gaps. */
function common(
  a: readonly string[],
  b: readonly string[]
): [ReadonlySet<number>, ReadonlySet<number>] {
  const width = b.length + 1
  const lengths = new Uint32Array((a.length + 1) * width)
  const at = (i: number, j: number) => lengths[i * width + j] ?? 0
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      lengths[i * width + j] =
        a[i] === b[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1))
  const [inA, inB] = [new Set<number>(), new Set<number>()]
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) {
      inA.add(i)
      inB.add(j)
      i += 1
      j += 1
    } else if (at(i + 1, j) >= at(i, j + 1)) i += 1
    else j += 1
  }
  return [inA, inB]
}

/** Marks the words of each text that the other does not have in the same place. */
export function wordDiff(before: string, after: string): WordDiff {
  const [a, b] = [words(before), words(after)]
  const shorter = Math.min(a.length, b.length)
  let head = 0
  while (head < shorter && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < shorter - head && a.at(-1 - tail) === b.at(-1 - tail)) tail += 1

  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  const [inA, inB] =
    midA.length * midB.length > MAX_PAIRS
      ? [new Set<number>(), new Set<number>()]
      : common(midA, midB)
  const kept = (length: number, middle: ReadonlySet<number>) =>
    new Set(
      Array.from({ length }, (_, index) => index).filter(
        (index) =>
          index < head || index >= length - tail || middle.has(index - head)
      )
    )
  return {
    before: pieces(a, kept(a.length, inA)),
    after: pieces(b, kept(b.length, inB)),
  }
}

/** Words kept on each side of a change, where the rest of a long text is left out. */
const AROUND = 160
const GAP = " … "

/**
 * The pieces within `limit` characters: long unchanged stretches lose their middle first, then the
 * end goes. `cut` says that something is missing.
 */
export function shorten(
  all: readonly Piece[],
  limit: number
): { pieces: Piece[]; cut: boolean } {
  const total = all.reduce((sum, piece) => sum + piece.text.length, 0)
  if (total <= limit) return { pieces: [...all], cut: false }
  let room = limit
  const short: Piece[] = []
  all.forEach((piece, index) => {
    if (room <= 0) return
    const first = index === 0
    const last = index === all.length - 1
    const { text } = piece
    const kept =
      piece.changed || text.length <= 2 * AROUND + GAP.length
        ? text
        : `${first ? "" : text.slice(0, AROUND)}${GAP}${last ? "" : text.slice(-AROUND)}`
    short.push({
      text: kept.length > room ? `${kept.slice(0, room)}…` : kept,
      changed: piece.changed,
    })
    room -= kept.length
  })
  return { pieces: short, cut: true }
}
