import { findPrivate, maskedText, sentences } from "@eido/schemas"
import type {
  AccessHide,
  AccessSegment,
  MaskOptions,
  MaskedItem,
} from "@eido/schemas"

// How a text is made safe and short before anything outside this folder sees it.

/** More of a text than this is never read here; a summary or a judgement never needs it. */
export const MAX_TEXT = 120_000
/** The most of a title anyone gets. */
export const MAX_ABOUT = 500

/**
 * What is read of a text: all of it, or as much of a very long one as ends with a whole sentence, so
 * that nothing stands there of which only the rest would say what it is.
 */
export function readOf(text: string): string {
  if (text.length <= MAX_TEXT) return text
  const head = text.slice(0, MAX_TEXT)
  const end = sentences(head).at(-1)?.at ?? 0
  return end > 0 ? head.slice(0, end) : cutToWords(head, MAX_TEXT - 1)
}

/**
 * The text without the passwords and sign-in codes in it. Everything this folder hands to a model
 * or to the gate goes through it first, so no summary or answer can hold one.
 *
 * With the `names` on an item and what a reader has hidden of it, a password that is told elsewhere
 * and is one of those names, or an address, stays: it is hidden from that reader as what it is. A
 * stranger can call anybody's name a password, and the item must not read differently for it.
 */
export function withoutSecrets(
  raw: string,
  part: Pick<MaskOptions, "under" | "item" | "given" | "names" | "shown"> & {
    hide?: MaskOptions["hide"]
  } = {}
): string {
  const { text, stretches } = findPrivate(readOf(raw), {
    hide: [],
    terms: {},
    ...part,
  })
  const kept: AccessSegment[] = []
  let at = 0
  for (const { at: from, kind, value } of stretches) {
    if (kind !== "secret") continue
    kept.push({ text: text.slice(at, from) }, { hidden: kind })
    at = from + value.length
  }
  return maskedText([...kept, { text: text.slice(at) }])
}

/** Every name on an item, with whom it is from. */
export const namesOn = ({
  names = [],
  who,
}: {
  names?: readonly string[]
  who?: string | undefined
}): string[] => [...names, ...(who === undefined ? [] : [who])]

export type TitledText = { title: string; text: string }

/** What a reader has hidden of who is on an item, and the names that show all the same. */
export type SeenPeople = {
  hide: readonly AccessHide[]
  shown: readonly string[]
}
export type ReadBy = (reader: SeenPeople) => TitledText
/** Every name on an item stays for the gate to hide. */
export const LEAVES_NAMES: SeenPeople = {
  hide: ["people", "contact"],
  shown: [],
}
/** Whoever sees everyone, and an AI model, which no name may explain a password to. */
export const SEES_ALL: SeenPeople = { hide: [], shown: [] }

/** Every part of an item, so what one of them gives away is hidden in all of them. */
export const partsOf = (
  { title, text }: TitledText,
  ...more: readonly string[]
): MaskedItem => [
  { text: title.slice(0, MAX_TEXT) },
  ...[text, ...more].map((part) => ({
    text: part.slice(0, MAX_TEXT),
    under: title,
  })),
]

/**
 * The title and the text of one item, each without what either of them gives away, or what the rest
 * of its thread does (`given`).
 */
export function itemWithoutSecrets(
  { title, text }: TitledText,
  item = partsOf({ title, text }),
  more: Parameters<typeof withoutSecrets>[1] = {}
): TitledText {
  return {
    title: withoutSecrets(title, { ...more, item }),
    text: withoutSecrets(text, { ...more, under: title, item }),
  }
}

/**
 * The same with the names on the item and its addresses left (`withoutSecrets`). Where one is, or
 * whom the item is from is a password, all of them come with it, and `readBy`, which reads the item
 * again for one reader. A password with a name in it is hidden only in part here, and the rest of it
 * can't be found once that is done.
 */
export function withNamesLeft(
  whole: TitledText,
  item: MaskedItem,
  given: readonly string[],
  from: Parameters<typeof namesOn>[0]
): TitledText & { passwords?: readonly string[]; readBy?: ReadBy } {
  const names = namesOn(from)
  const without = itemWithoutSecrets(whole, item, { given, names })
  if (given.length === 0) return without
  const readBy: ReadBy = ({ hide, shown }) =>
    itemWithoutSecrets(whole, item, {
      given,
      names,
      shown,
      hide: hide.filter((kind) => LEAVES_NAMES.hide.includes(kind)),
    })
  const safe = readBy(LEAVES_NAMES)
  const { who = "" } = from
  return safe.title === without.title &&
    safe.text === without.text &&
    withoutSecrets(who, { given }) === withoutSecrets(who)
    ? without
    : {
        ...safe,
        passwords: given,
        readBy,
      }
}

/** At most `cap` characters of a text, ending with a whole word. */
export function cutToWords(text: string, cap: number): string {
  const whole = text.trim()
  if (whole.length <= cap) return whole
  const head = whole.slice(0, cap + 1)
  const space = head.search(/\s\S*$/u)
  // One word longer than the cap has no better place to end, but never inside a character.
  if (space <= 0) return whole.slice(0, cap).replace(/[\uD800-\uDBFF]$/u, "")
  return head.slice(0, space).trimEnd()
}

/**
 * Lets whatever else waits run first. Reading and hiding an item are synchronous, and anyone can
 * send one that takes long, so this stands before each item and each step of one.
 */
export const breathe = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve))
