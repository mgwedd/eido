import { maskText, maskedText, sentences } from "@eido/schemas"
import type { MaskOptions, MaskedItem } from "@eido/schemas"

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
 * or to the gate goes through it first, so no summary, topic or answer can hold one.
 */
export const withoutSecrets = (
  text: string,
  part: Pick<MaskOptions, "under" | "item" | "names" | "given"> = {}
): string =>
  maskedText(maskText(readOf(text), { hide: [], terms: {}, ...part }))

export type TitledText = { title: string; text: string }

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
  given: readonly string[] = []
): TitledText {
  return {
    title: withoutSecrets(title, { item, given }),
    text: withoutSecrets(text, { under: title, item, given }),
  }
}

/** What stands where something was taken out, as `maskedText` writes it. */
export const HIDDEN = "[hidden]"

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
