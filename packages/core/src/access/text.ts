import { maskText, maskedText } from "@eido/schemas"

// How a text is made safe and short before anything outside this folder sees it.

/** More of a text than this is never read here; a summary or a judgement never needs it. */
export const MAX_TEXT = 120_000

/**
 * The text without the passwords and sign-in codes in it. Everything this folder hands to a model
 * or to the gate goes through it first, so no summary, topic or answer can hold one.
 */
export const withoutSecrets = (text: string): string =>
  maskedText(maskText(text.slice(0, MAX_TEXT), { hide: [], terms: {} }))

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
