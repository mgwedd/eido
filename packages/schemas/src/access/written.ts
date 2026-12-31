import type { AccessArea, GateAssistantApart } from "../generated/types"
import { sameItem } from "./decide"
import { foldCase } from "./exact"
import { wordsHeld } from "./find"
import { HIDDEN } from "./mask-secrets"
import { foldText } from "./mask-text"
import { once } from "./once"

// Finds a text again that a reader wrote with stand-ins in it, once the real people are in their
// places (ADR 0025), where no id says that it is that text: the subject of an email, which every
// reply carries on. The places of the stand-ins are gaps that any text fills. So what is found is
// the same whoever is behind them, and nobody can test a guess by what is found.

/** What a reader wrote around its stand-ins, in order: one piece more than there are gaps. */
export type Between = readonly string[]

/** What mail programs put before the subject of a mail that is answered or passed on. */
export const REPLY_PREFIX = /^(?:\s*(?:re|fwd?|aw|wg)\s*:)+/iu

/** A title, read once for all that it is compared with. */
export type ReadTitle = {
  folded: string
  /** What a mail program put before it: "Re: " and the like, or "". */
  prefix: string
  /** All of it, cut where a password or a code was taken out: a gap too. */
  whole: readonly string[]
  /** The same from each place where a subject can start: after what mail programs put before one. */
  subjects: readonly (readonly string[])[]
}

const plain = (text: string) => foldText(text).replace(/\s+/gu, " ").trim()

export function readTitle(title: string): ReadTitle {
  const text = plain(title)
  const folded = foldCase(text)
  const prefix = REPLY_PREFIX.exec(text)?.[0] ?? ""
  const from = (start: number) => folded.slice(start).split(HIDDEN)
  const whole = from(0)
  return {
    folded,
    prefix: prefix === "" ? "" : `${prefix} `,
    whole,
    // The prefix comes first: with a gap at the start of the subject it would be a part of that.
    subjects: [
      ...(prefix === "" ? [] : [from(prefix.length + 1)]),
      whole,
      ...[...folded.matchAll(/[:\]] ?/gu)].map(({ 0: end, index }) =>
        from(index + end.length)
      ),
    ],
  }
}

/** The pieces as they are compared, without the spaces around the whole. */
const compared = (between: Between): string[] =>
  between.map((piece, i) => {
    const text = foldCase(foldText(piece).replace(/\s+/gu, " "))
    const from = i === 0 ? text.trimStart() : text
    return i === between.length - 1 ? from.trimEnd() : from
  })

/** Each is folded once, however many titles it is compared with. */
const ofTitle = once(compared)
/** The pieces of a subject, without what a mail program would put or drop before it. */
const ofSubject = once<Between, string[]>(([first = "", ...rest]) =>
  compared([foldText(first).trimStart().replace(REPLY_PREFIX, ""), ...rest])
)

/** Scripts that put no space between two words, for a character class. */
export const UNSPACED =
  "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}"
const WORD = new RegExp(`[\\p{L}\\p{M}]{3}|[${UNSPACED}]{2}`, "u")

/**
 * Whether there is a word around the gaps, longer than "a" or "to". Without one, nearly any subject
 * would be that one.
 */
export const hasWords = (between: Between): boolean =>
  ofSubject(between).some((piece) => WORD.test(piece))

/** Whether these pieces stand in a text in their order, from its start to its end, with any gaps. */
function runsThrough(pieces: readonly string[], text: string): boolean {
  // Most texts end here: this runs for every subject beside every mail.
  if (!text.startsWith(pieces[0] ?? "")) return false
  const [first = "", ...rest] = pieces
  let at = first.length
  const last = rest.pop()
  if (last === undefined) return at === text.length
  for (const piece of rest) {
    const found = text.indexOf(piece, at)
    if (found === -1) return false
    at = found + piece.length
  }
  return at <= text.length - last.length && text.endsWith(last)
}

/** The same, for a text that may have gaps of its own. Two gaps can hold what the other one lacks. */
function agrees(pieces: readonly string[], others: readonly string[]): boolean {
  if (others.length === 1) return runsThrough(pieces, others[0] ?? "")
  if (pieces.length === 1) return runsThrough(others, pieces[0] ?? "")
  const [start = "", end = ""] = [pieces[0], pieces.at(-1)]
  const [otherStart = "", otherEnd = ""] = [others[0], others.at(-1)]
  return (
    (start.startsWith(otherStart) || otherStart.startsWith(start)) &&
    (end.endsWith(otherEnd) || otherEnd.endsWith(end))
  )
}

/** Whether a title is one that a reader wrote this way. */
export const isWritten = (between: Between, title: ReadTitle): boolean =>
  agrees(ofTitle(between), title.whole)

/** Whether a subject is one that a reader wrote this way, whatever somebody put before it. */
export const isSubject = (
  between: Between,
  { subjects }: ReadTitle
): boolean => {
  const pieces = ofSubject(between)
  return subjects.some((subject) => agrees(pieces, subject))
}

/**
 * What a text to a conversation is known by, for a hash: its letters and digits alone, since an app
 * can store its spaces, quotes and line ends in another way, or its signs where it has nothing else.
 * One with a single person is known by their handle: a Mac can keep their iMessages and their SMS
 * apart, and store a text in either. Undefined for a text with nothing in it.
 */
export function textKey(
  conversation: string,
  text: string
): string | undefined {
  const folded = foldCase(foldText(text)).replace(/\s/gu, "")
  const words = folded.replace(/[^\p{L}\p{N}]/gu, "") || folded
  const [, handle = conversation] = conversation.split(";-;")
  return words === "" ? undefined : JSON.stringify([foldCase(handle), words])
}

/** The day an app says it made something may be a day off from the gate's clock. */
const SLACK_MS = 2 * 86_400_000
/**
 * Whether something that was last changed `at` is clearly older than what a reader did `since`. One
 * without a date may not be.
 */
export const isBefore = (
  at: string | null | undefined,
  since: string
): boolean => Date.parse(at ?? "") < Date.parse(since) - SLACK_MS
/** Whether something that was made `at` is clearly newer. One without a date may not be. */
export const isAfter = (
  at: string | null | undefined,
  since: string
): boolean => Date.parse(at ?? "") > Date.parse(since) + SLACK_MS

type Item = {
  area: AccessArea
  id: string
  titled?: string | undefined
  changed?: string | undefined
}
type Titled = GateAssistantApart["titled"][number]

/** What a reader wrote that could be this title. */
function writtenAs(
  { titled: all }: GateAssistantApart,
  { area, titled, changed }: Item
): Titled[] {
  if (titled === undefined || !all.some((one) => one.area === area)) return []
  const title = readTitle(titled)
  const is = area === "email" ? isSubject : isWritten
  // The title first: nearly every item has another one, and to read a date takes longer.
  return all.filter(
    (one) =>
      one.area === area &&
      is(one.between, title) &&
      !isBefore(changed, one.since)
  )
}

/** Whether an item is among those that a reader's question may not draw on. */
export const isApart = (
  apart: GateAssistantApart | undefined,
  item: Item
): boolean =>
  apart !== undefined &&
  (apart.items.some(
    ({ area, id }) => area === item.area && sameItem(area, id, item.id)
  ) ||
    writtenAs(apart, item).length > 0)

/**
 * How many of a search's words a mail holds that a reader wrote by stand-in, or undefined for any
 * other. Only what it wrote around the names in the subject counts: whatever else holds a word may
 * hold it as a name. Where more than one of its subjects fit, what all of them hold, so that the
 * count does not say which it is. One the owner changed holds none, and neither does a file.
 */
export function wordsWritten(
  apart: GateAssistantApart | undefined,
  item: Item & { within?: unknown },
  words: readonly string[]
): number | undefined {
  const written = apart === undefined ? [] : writtenAs(apart, item)
  if (written.length === 0) return undefined
  return item.within !== undefined || written.some(({ changed }) => changed)
    ? 0
    : words.filter((word) =>
        written.every(
          ({ between }) => wordsHeld([word], { text: between.join("\n") }) === 1
        )
      ).length
}
