import { HIDDEN, findPrivate, placesOfSigns, signsOf } from "@eido/schemas"
import type { MaskOptions } from "@eido/schemas"
import { cutToWords } from "../access/text"
import type { Passage } from "../ask/passages"

// Shortens a text for an AI outside eido (ADR 0012). The gate hides details in what it is handed,
// and what says that a number is an account's can be in a part that is left out. So details are
// looked for in the whole text first, and one that would not be found again in what is left of it
// goes here already.

export type Hiding = Pick<MaskOptions, "hide" | "terms" | "flags" | "names"> & {
  /** The signs of the details that any part of the item gives away (`detailsOf`). */
  known?: readonly string[]
}

export const bytes = (text: string): number => Buffer.byteLength(text, "utf8")

interface Detail {
  /** Its number among the stretches of the whole text. */
  index: number
  start: number
  end: number
}

type Found = ReturnType<typeof findPrivate>

/** A shorter one can stand in another number or word by chance. */
const LEAST_SIGNS = 5
/** Each longer one costs a search of the whole text, so only so many of those are looked for. */
const LONG_SIGNS = 24
const MOST_LONG = 200

/**
 * What a hidden number can be repeated as. The finder can take the words before it, or a year or a
 * count after it, for a part of it: "policy number 47-1822", "account 47-1822 10 days left".
 */
function numbersIn(value: string): string[] {
  const at = value.search(/\S*\d/u)
  if (at === -1) return []
  const groups = value.slice(at).trim().split(/\s+/u)
  return groups.map((_, index) => groups.slice(0, index + 1).join(" "))
}

/**
 * The details of an item that are looked for wherever it repeats them: "my account 47-1822" says
 * what another part means by a bare 47-1822. The gate sees only the parts it is handed, so it could
 * not tell. A name is not among them, since it can be part of another word.
 */
export function detailsOf(
  parts: readonly { text: string; under?: string }[],
  hiding: Hiding
): string[] {
  if (hiding.hide.length === 0) return []
  const found = parts.flatMap(({ text, under = "" }) =>
    findPrivate(text, { ...hiding, under }).stretches.flatMap(
      ({ kind, label, value }) =>
        kind === "secret" || kind === "sensitive" || label === "name"
          ? []
          : kind === "numbers"
            ? numbersIn(value).map(signsOf)
            : label === undefined
              ? []
              : [signsOf(value)]
    )
  )
  const known = [...new Set(found)].filter(
    ({ length }) => length >= LEAST_SIGNS
  )
  return [
    ...known.filter(({ length }) => length <= LONG_SIGNS),
    ...known.filter(({ length }) => length > LONG_SIGNS).slice(0, MOST_LONG),
  ]
}

/** What is found in a text, and what repeats a known detail there without saying what it is. */
function findIn(whole: string, hiding: Hiding, under: string) {
  const found = findPrivate(whole, { ...hiding, under })
  const stretches: Found["stretches"] = []
  const add = (at: number, end: number) => {
    if (end > at)
      stretches.push({
        at,
        kind: "numbers",
        value: found.text.slice(at, end),
      })
  }
  const places = placesOfSigns(found.text, hiding.known ?? [])
  let next = 0
  let read = 0
  /** Up to `end`, all of a repeated detail that is not in a stretch already. */
  const addUpTo = (end: number) => {
    for (let place = places[next]; place !== undefined; place = places[next]) {
      if (place.start >= end) break
      const at = Math.max(place.start, read)
      add(at, Math.min(place.end, end))
      read = Math.max(at, Math.min(place.end, end))
      if (place.end > end) break
      next++
    }
    read = Math.max(read, end)
  }
  for (const stretch of found.stretches) {
    addUpTo(stretch.at)
    stretches.push(stretch)
    read = stretch.at + stretch.value.length
  }
  addUpTo(found.text.length)
  return {
    text: found.text,
    stretches,
    repeated: stretches.length > found.stretches.length,
  }
}

/** These passages with every hidden stretch taken out, but the details that `keep` lets stand. */
function written(
  { text, stretches }: Found,
  /** In order, and apart from each other, as the stretches are. */
  passages: readonly Passage[],
  keep: (index: number) => boolean
): { text: string; details: Detail[] } {
  let out = ""
  const details: Detail[] = []
  let next = 0
  passages.forEach((passage, order) => {
    if (order > 0) out += "\n[...]\n"
    let at = passage.start
    let hidden = false
    for (let index = next; index < stretches.length; index++) {
      const stretch = stretches[index]
      if (stretch === undefined || stretch.at >= passage.end) break
      const end = stretch.at + stretch.value.length
      // One that goes on past this passage can be in the next one as well.
      if (end <= passage.end) next = index + 1
      if (end <= at) continue
      if (stretch.at > at) {
        out += text.slice(at, stretch.at)
        hidden = false
      }
      const whole = stretch.at >= at && end <= passage.end
      if (whole && !hidden && keep(index)) {
        details.push({
          index,
          start: out.length,
          end: out.length + stretch.value.length,
        })
        out += stretch.value
      } else {
        if (!hidden) out += HIDDEN
        hidden = true
      }
      at = Math.min(end, passage.end)
    }
    out += text.slice(at, passage.end)
  })
  const blank = out.length - out.trimStart().length
  return {
    text: out.slice(blank),
    details: details.map(({ index, start, end }) => ({
      index,
      start: start - blank,
      end: end - blank,
    })),
  }
}

/** How much of a text there is room for. Without `bytes`, only the characters count. */
export type Room = { characters: number; bytes?: number }

const fits = (text: string, { characters, bytes: most }: Room): boolean =>
  text.length <= characters && (most === undefined || bytes(text) <= most)

/** The start of it that there is room for, ending with a whole word and detail. */
function start(
  { text, details }: ReturnType<typeof written>,
  room: Room
): string {
  let kept = cutToWords(text, room.characters)
  const most = room.bytes ?? Infinity
  while (bytes(kept) > most)
    kept = cutToWords(kept, Math.floor((kept.length * most) / bytes(kept)))
  const { length } = kept
  const split = details.find((one) => one.start < length && length < one.end)
  return split === undefined ? kept : kept.slice(0, split.start).trimEnd()
}

/** The details that would not be hidden, whole, by whoever looks for them in this text alone. */
function missed(
  kept: string,
  details: readonly Detail[],
  options: MaskOptions
): number[] {
  const again = findPrivate(kept, options)
  const seen = again.text === kept
  return details.flatMap((detail) => {
    if (detail.start >= kept.length) return []
    let at = detail.start
    for (const stretch of again.stretches)
      if (stretch.at <= at) at = Math.max(at, stretch.at + stretch.value.length)
    return seen && at >= detail.end ? [] : [detail.index]
  })
}

/**
 * The start of a text, or of the passages that `pick` chooses of it, as far as there is room: all of
 * it where it fits. A detail stays only where the gate will find all of it. `above` is what the text
 * stands under on the Mac, and `sent` what it will stand under for the gate. `all` says that nothing
 * was left out for want of room.
 */
export function shorten(
  whole: string,
  room: Room,
  hiding: Hiding,
  { above, sent }: { above: string; sent: string },
  pick: (text: string) => readonly Passage[] | null = () => null
): { text: string; all: boolean } {
  const fitting = fits(whole, room)
  const same = fitting && above === sent
  if (same && (hiding.known ?? []).length === 0)
    return { text: whole, all: true }
  const found = findIn(whole, hiding, above)
  if (same && !found.repeated) return { text: whole, all: true }
  const picked = fitting ? null : pick(found.text)
  const passages = picked ?? [{ start: 0, end: found.text.length }]
  const result = (made: string, text: string) => ({
    text,
    all: picked === null && text === made.trim(),
  })
  // A secret, a sensitive passage and a guess at where something starts and ends are never kept.
  const gone = new Set(
    found.stretches.flatMap(({ kind, label }, index) =>
      label === undefined || kind === "secret" || kind === "sensitive"
        ? [index]
        : []
    )
  )
  for (const last of [false, true]) {
    const made = written(found, passages, (index) => !gone.has(index))
    const kept = start(made, room)
    const lost = missed(kept, made.details, { ...hiding, under: sent })
    if (lost.length === 0) return result(made.text, kept)
    if (last) break
    for (const index of lost) gone.add(index)
  }
  const made = written(found, passages, () => false)
  return result(made.text, start(made, room))
}
