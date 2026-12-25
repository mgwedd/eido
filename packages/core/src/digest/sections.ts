import {
  DEFAULT_CHARS_PER_TOKEN,
  ESTIMATE_BOUNDARY,
  fence,
  normalizeMaterial,
  estimateTokens,
  plainContent,
  toMaterial,
} from "../inference/index"
import type {
  FencedBlock,
  InjectionFlag,
  MaterialSource,
  PromptPart,
} from "../inference/index"
import { DigestBuildError } from "./types"
import type { DigestSubject } from "./types"

// Splits a source into sections that fit the section budget. Each message or page is one material
// block whose `ref` attribute the model cites back. Cuts fall on message or page boundaries; a
// reply stays with the message it answers when the pair fits. A message or page that alone
// exceeds the budget is split at paragraph boundaries, and a single paragraph that is itself too
// large at a line, a sentence or a space, so every character reaches the model. Only one with no
// such place is cut between code points, and that section says so (`torn`). A section can be halved
// again when the model's reply to it is cut short.
//
// Sizes are in estimator characters (`sizeOf`), not code points: the token estimate counts a
// code point of a non-Latin script as a whole token.

interface Segment {
  source: MaterialSource
  ref: string
  /** The normalized text in the block. */
  body: string
  part: string | undefined
  torn: boolean
  provenance: InjectionFlag
  block: FencedBlock
  /** Size of the block as the model reads it. */
  chars: number
}

export interface Section {
  /** The content of one model input: material blocks, then the task line. */
  content: PromptPart[]
  /**
   * Whether a text in it was cut where a number or a name may go on. Masking finds only whole ones,
   * so such a section is summarized on the Mac.
   */
  torn: boolean
  /** The same text as two smaller sections, or undefined when it is too small to split. */
  halve(): [Section, Section] | undefined
}

export interface SectionPlan {
  sections: Section[]
  splitSegments: number
  provenance: ReadonlyMap<string, InjectionFlag>
}

/** The last line of every section input, after the material. */
export const SECTION_TASK = "Summarize the material blocks above."

const SEPARATOR = "\n\n"

/** A message or page piece under this size is not split further. */
const MIN_HALF_CHARS = 200

// Three copies of one code point estimate to exactly the characters that one counts as.
const weightOf = (char: string): number =>
  estimateTokens(char.repeat(DEFAULT_CHARS_PER_TOKEN))

/** The characters `estimateTokens` counts in `text`. */
function sizeOf(text: string): number {
  if (/^[\x00-\x7f]*$/.test(text)) return text.length
  let size = 0
  for (const char of text) size += weightOf(char)
  return size
}

const blockChars = (block: FencedBlock): number =>
  sizeOf(plainContent([block], ESTIMATE_BOUNDARY))

const FRAME_CHARS = sizeOf(`${SEPARATOR}${SECTION_TASK}`)

/** A section's content: its blocks, then the task line. */
function sectionContent(blocks: readonly FencedBlock[]): PromptPart[] {
  const parts: PromptPart[] = []
  for (const block of blocks) {
    if (parts.length > 0) parts.push(SEPARATOR)
    parts.push(block)
  }
  parts.push(`${SEPARATOR}${SECTION_TASK}`)
  return parts
}

// Reserves room for the longest part label so a split piece never overflows once labelled.
const WIDEST_PART = "99999 of 99999"

interface Piece {
  text: string
  /** Its start or end is no place a reader would pause, so it can hold half a number or a name. */
  torn: boolean
}

/** A word that may be one part of a number, a date, an address or a name written with spaces. */
const PART_OF_DETAIL = /[\p{Lu}\p{N}]/u
const SENTENCE_END = /[.!?\u2026\u3002\uFF01\uFF1F]["'\u2019\u201D)\]]{0,3}$/u
/** Blank space, or the end of a sentence in a script that puts none after it. */
const PAUSE = /\s+|(?<=[\u3002\uFF01\uFF1F])(?=\S)/gu

/**
 * Where to end a piece that starts at `from` and may reach `most`: the last line end in its second
 * half, else the last sentence end, else the last space. Never between two words that may be one
 * number or name, since each half would go out unmasked. Undefined when there is no such place.
 */
function pauseBefore(
  text: string,
  from: number,
  most: number
): number | undefined {
  const last: { line?: number; sentence?: number; space?: number } = {}
  for (const { 0: gap, index } of text.slice(from, most + 1).matchAll(PAUSE)) {
    const start = from + index
    const end = Math.min(start + gap.length, most)
    if (end - from < (most - from) / 2) continue
    const [before = ""] =
      /\S*$/u.exec(text.slice(Math.max(0, start - 80), start)) ?? []
    const [, after = ""] =
      /^\s*(\S*)/u.exec(text.slice(start, start + 160)) ?? []
    if (gap !== "" && PART_OF_DETAIL.test(before) && PART_OF_DETAIL.test(after))
      continue
    if (gap.includes("\n")) last.line = end
    else if (SENTENCE_END.test(before)) last.sentence = end
    else last.space = end
  }
  return last.line ?? last.sentence ?? last.space
}

/** How far a piece that starts at `from` can reach within `room`, by at least one code point. */
function reach(text: string, from: number, room: number): number {
  let at = from
  let size = 0
  while (at < text.length) {
    const char = String.fromCodePoint(text.codePointAt(at) ?? 0)
    size += sizeOf(char)
    if (at > from && size > room) break
    at += char.length
  }
  return at
}

/** Cuts `text` into pieces of at most `room`, at a pause where there is one. */
function chunk(text: string, room: number): Piece[] {
  const pieces: Piece[] = []
  let from = 0
  let torn = false
  while (from < text.length) {
    const most = reach(text, from, room)
    const pause = most === text.length ? most : pauseBefore(text, from, most)
    const end = pause ?? most
    pieces.push({
      text: text.slice(from, end),
      torn: torn || pause === undefined,
    })
    torn = pause === undefined
    from = end
  }
  return pieces
}

function splitBody(body: string, room: number): Piece[] {
  const pieces: Piece[] = []
  let current = ""
  const flush = (): void => {
    if (current !== "") pieces.push({ text: current, torn: false })
    current = ""
  }
  for (const paragraph of body.split(/\n{2,}/)) {
    const joined = current === "" ? paragraph : `${current}\n\n${paragraph}`
    if (sizeOf(joined) <= room) {
      current = joined
      continue
    }
    flush()
    if (sizeOf(paragraph) <= room) {
      current = paragraph
      continue
    }
    pieces.push(...chunk(paragraph, room))
  }
  flush()
  return pieces
}

/** Two non-empty halves of `body`: at the paragraph break nearest the middle, when one is near. */
function cutInTwo(body: string): [Piece, Piece] {
  const middle = body.length / 2
  let best: { start: number; end: number } | undefined
  for (const match of body.matchAll(/\n{2,}/g)) {
    const start = match.index
    if (start < middle / 2 || start > middle * 1.5) continue
    if (
      best === undefined ||
      Math.abs(start - middle) < Math.abs(best.start - middle)
    )
      best = { start, end: start + match[0].length }
  }
  if (best !== undefined)
    return [
      { text: body.slice(0, best.start), torn: false },
      { text: body.slice(best.end), torn: false },
    ]
  const most = reach(body, 0, Math.ceil(sizeOf(body) / 2))
  const pause = pauseBefore(body, 0, most)
  const at = pause ?? most
  const torn = pause === undefined
  return [
    { text: body.slice(0, at), torn },
    { text: body.slice(at), torn },
  ]
}

function segment(
  source: MaterialSource,
  ref: string,
  { text: body, torn }: Piece,
  part?: string,
  provenance?: InjectionFlag
): Segment {
  const block = fence(
    toMaterial(body, {
      source,
      ref,
      ...(part === undefined ? {} : { part }),
    })
  )
  return {
    source,
    ref,
    body,
    part,
    torn,
    provenance: provenance ?? block,
    block,
    chars: blockChars(block),
  }
}

function section(segments: readonly Segment[]): Section {
  return {
    content: sectionContent(segments.map((s) => s.block)),
    torn: segments.some((s) => s.torn),
    halve() {
      if (segments.length > 1) {
        const middle = Math.ceil(segments.length / 2)
        return [
          section(segments.slice(0, middle)),
          section(segments.slice(middle)),
        ]
      }
      const [only] = segments
      if (only === undefined || sizeOf(only.body) < 2 * MIN_HALF_CHARS)
        return undefined
      const half = (piece: Piece, i: number): Section =>
        section([
          segment(
            only.source,
            only.ref,
            { ...piece, torn: piece.torn || only.torn },
            only.part === undefined
              ? `${String(i)} of 2`
              : `${only.part}, half ${String(i)}`,
            only.provenance
          ),
        ])
      const [first, second] = cutInTwo(only.body)
      return [half(first, 1), half(second, 2)]
    },
  }
}

function segmentsOf(
  source: MaterialSource,
  ref: string,
  raw: string,
  maxChars: number
): { segments: Segment[]; split: boolean } {
  // Split the normalized text, so a piece never grows when it is normalized again.
  const body = normalizeMaterial(raw)
  // The whole text's flags: what every piece of it carries.
  const provenance = fence(toMaterial(raw, { source, ref }))
  if (blockChars(provenance) <= maxChars) {
    return {
      segments: [
        {
          source,
          ref,
          body,
          part: undefined,
          torn: false,
          provenance,
          block: provenance,
          chars: blockChars(provenance),
        },
      ],
      split: false,
    }
  }
  const overhead = blockChars(
    fence(toMaterial("", { source, ref, part: WIDEST_PART }))
  )
  const room = maxChars - overhead
  if (room < 1) {
    throw new DigestBuildError(
      `section budget is too small for reference ${ref}`
    )
  }
  const pieces = splitBody(body, room)
  return {
    segments: pieces.map((piece, i) =>
      segment(
        source,
        ref,
        piece,
        `${String(i + 1)} of ${String(pieces.length)}`,
        provenance
      )
    ),
    split: true,
  }
}

/** Units that stay together: a reply with the message it answers, a page alone. */
function unitsOf(
  subject: DigestSubject,
  maxChars: number
): { units: Segment[][]; splitSegments: number } {
  const units: Segment[][] = []
  let splitSegments = 0
  if (subject.kind === "document") {
    for (const { page, text } of subject.pages) {
      const { segments, split } = segmentsOf(
        "document",
        String(page),
        text,
        maxChars
      )
      units.push(segments)
      if (split) splitSegments += 1
    }
    return { units, splitSegments }
  }
  let lastId: string | undefined
  let lastUnitIsSingle = false
  for (const message of subject.messages) {
    const { segments, split } = segmentsOf(
      "mail",
      message.id,
      message.body,
      maxChars
    )
    if (split) splitSegments += 1
    const answersLast =
      message.inReplyTo !== undefined &&
      message.inReplyTo === lastId &&
      lastUnitIsSingle
    const last = units[units.length - 1]
    if (answersLast && last !== undefined) {
      last.push(...segments)
      lastUnitIsSingle = false
    } else {
      units.push(segments)
      lastUnitIsSingle = !split
    }
    lastId = message.id
  }
  return { units, splitSegments }
}

const SEPARATOR_CHARS = sizeOf(SEPARATOR)

export function planSections(
  subject: DigestSubject,
  budget: number
): SectionPlan {
  // A section's blocks, with their separators, plus the task line fit the budget.
  const maxChars = budget * DEFAULT_CHARS_PER_TOKEN - FRAME_CHARS
  const { units, splitSegments } = unitsOf(subject, maxChars)
  const sections: Section[] = []
  let current: Segment[] = []
  let currentChars = 0

  const flush = (): void => {
    if (current.length > 0) {
      sections.push(section(current))
    }
    current = []
    currentChars = 0
  }
  const unitChars = (unit: readonly Segment[]): number =>
    unit.reduce((sum, s) => sum + s.chars, 0) +
    SEPARATOR_CHARS * (unit.length - 1)
  const add = (unit: Segment[]): void => {
    if (unit.length > 1 && unitChars(unit) > maxChars) {
      // The pair cannot share one section, so each message stands alone.
      for (const segment of unit) add([segment])
      return
    }
    const extra = unitChars(unit) + (current.length > 0 ? SEPARATOR_CHARS : 0)
    if (current.length > 0 && currentChars + extra > maxChars) flush()
    currentChars += unitChars(unit) + (current.length > 0 ? SEPARATOR_CHARS : 0)
    current.push(...unit)
  }

  for (const unit of units) add(unit)
  flush()
  const provenance = new Map<string, InjectionFlag>()
  for (const unit of units) {
    for (const segment of unit) {
      provenance.set(segment.ref, {
        injectionSuspected: segment.provenance.injectionSuspected,
        reasons: segment.provenance.reasons,
      })
    }
  }
  return { sections, splitSegments, provenance }
}
