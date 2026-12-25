import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import type { OffsetTable } from "../parsers/types"
import { findSigns } from "./signs"
import type { Passage } from "./types"

// Obligation prefilter: only passages around a sign that something is asked (`signs.ts`) reach the
// model, so a small model reads a few windows instead of the whole document.

export const DEFAULT_WINDOW_CHARS = 1500
export const DEFAULT_MAX_PASSAGES = 12

export type PrefilterOptions = {
  /** Longest passage, in UTF-16 code units. Default 1,500. */
  windowChars?: number
  /** Most passages sent to the model. Default 12. */
  maxPassages?: number
  /** Tokens the chosen passages may take together, overhead included. Default: no limit. */
  tokenBudget?: number
  /** Tokens each passage costs on top of its own text (system prompt, wrapper, reply). Default 0. */
  overheadTokens?: number
  charsPerToken?: number
}

export type PrefilterResult = {
  /** The passages to read, in document order. */
  passages: Passage[]
  /** Every merged window the signs produced, chosen or not. */
  total: number
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`)
  }
  return value
}

type Range = [start: number, end: number]

/**
 * Where `text` splits into sources: `[start, end)` for each message or message part of the offset
 * table, in order, without the line break between two.
 */
function sources(text: string, offsets: OffsetTable): Range[] {
  const result: Range[] = []
  let start = 0
  for (let i = 1; i < offsets.length; i += 1) {
    // i - 1 and i are in range: the loop runs from 1 to offsets.length - 1.
    const previous = offsets[i - 1]!
    const entry = offsets[i]!
    if (
      entry.offset > start &&
      (entry.messageId !== previous.messageId || entry.part !== previous.part)
    ) {
      result.push([start, entry.offset - 1])
      start = entry.offset
    }
  }
  result.push([start, text.length])
  return result
}

/** Paragraphs of `text`, in order, as `[start, end)`. A paragraph ends at a blank line. */
export function paragraphs(text: string): Range[] {
  const result: Range[] = []
  let start = 0
  for (const match of text.matchAll(/\n(?:[ \t\r]*\n)+/g)) {
    if (match.index > start) result.push([start, match.index])
    start = match.index + match[0].length
  }
  if (start < text.length) result.push([start, text.length])
  return result
}

/** The window for a sign: the paragraphs it stands in, or `cap` characters of them centred on it. */
function windowFor([start, end]: Range, [ps, pe]: Range, cap: number): Range {
  if (pe - ps <= cap) return [ps, pe]
  const from = Math.max(
    ps,
    start - Math.floor(Math.max(0, cap - (end - start)) / 2)
  )
  const to = Math.min(pe, from + cap)
  return [Math.max(ps, to - cap), to]
}

type Window = { start: number; end: number; strong: boolean }

/**
 * Windows that overlap, or are neighbours with only a blank line between them, merge while the
 * union fits `cap`: a bill laid out one line a paragraph is one passage. An overlapping window that
 * does not fit starts where the earlier one ends.
 */
function mergeWindows(
  text: string,
  windows: readonly Window[],
  cap: number
): Window[] {
  const merged: Window[] = []
  for (const window of windows) {
    const last = merged.at(-1)
    if (
      last === undefined ||
      (window.start >= last.end &&
        (window.end - last.start > cap ||
          text.slice(last.end, window.start).trim() !== ""))
    ) {
      merged.push({ ...window })
    } else if (window.end - last.start <= cap) {
      last.end = Math.max(last.end, window.end)
      last.strong ||= window.strong
    } else {
      // The union is over the cap, so end > last.start + cap >= last.end: the rest is not empty.
      const rest = text.slice(last.end, window.end).trimStart()
      merged.push({ ...window, start: window.end - rest.length })
    }
  }
  return merged
}

/** The merged windows around every sign in one source, in order. */
function windowsIn(text: string, cap: number): Window[] {
  const paras = paragraphs(text)
  const windows: Window[] = []
  let first = 0
  for (const { start, end, strong } of findSigns(text)) {
    // A sign starts and ends in words, and blank lines are whitespace, so paragraphs hold both.
    while (paras[first]![1] <= start) first += 1
    let last = first
    while (paras[last]![1] < end) last += 1
    const [from, to] = windowFor(
      [start, end],
      [paras[first]![0], paras[last]![1]],
      cap
    )
    windows.push({ start: from, end: to, strong })
  }
  return mergeWindows(
    text,
    windows.sort((a, b) => a.start - b.start),
    cap
  )
}

/** `k` indices out of `n`, spread evenly by position: the middle of each of `k` equal slices. */
export function evenlySpaced(n: number, k: number): number[] {
  return Array.from({ length: k }, (_, i) => Math.floor(((i + 0.5) * n) / k))
}

/**
 * Passages around the signs that something is asked. Each sign becomes the paragraphs it stands in
 * (capped at `windowChars`), and overlapping and neighbouring windows are merged. When there are
 * more than `maxPassages`, or they do not fit `tokenBudget`, the ones with a strong sign come
 * first, and those read of either kind are spread evenly across the document rather than taken
 * from its start. No sign gives no passages.
 */
export function selectCandidatePassages(
  text: string,
  offsets: OffsetTable,
  opts: PrefilterOptions = {}
): PrefilterResult {
  const cap = positiveInteger(
    "windowChars",
    opts.windowChars ?? DEFAULT_WINDOW_CHARS
  )
  const maxPassages = positiveInteger(
    "maxPassages",
    opts.maxPassages ?? DEFAULT_MAX_PASSAGES
  )
  const budget = opts.tokenBudget ?? Number.POSITIVE_INFINITY
  const overhead = opts.overheadTokens ?? 0
  const charsPerToken = opts.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN

  const strong: Passage[] = []
  const weak: Passage[] = []
  for (const [from, to] of sources(text, offsets))
    for (const window of windowsIn(text.slice(from, to), cap)) {
      const start = from + window.start
      const end = from + window.end
      const passage = { start, end, text: text.slice(start, end) }
      ;(window.strong ? strong : weak).push(passage)
    }

  const cost = (passages: Passage[]): number =>
    passages.reduce(
      (sum, passage) =>
        sum + estimateTokens(passage.text, charsPerToken) + overhead,
      0
    )
  // evenlySpaced returns indices below the length, since (i + 0.5) * n / k < n for i < k.
  const spread = (passages: Passage[], k: number): Passage[] =>
    evenlySpaced(passages.length, k).map((i) => passages[i]!)
  const total = strong.length + weak.length
  for (let k = Math.min(total, maxPassages); k > 0; k -= 1) {
    const strongRead = Math.min(k, strong.length)
    const chosen = [
      ...spread(strong, strongRead),
      ...spread(weak, k - strongRead),
    ].sort((a, b) => a.start - b.start)
    if (cost(chosen) <= budget) return { passages: chosen, total }
  }
  return { passages: [], total }
}
