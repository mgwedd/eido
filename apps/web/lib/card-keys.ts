import { isTypingTarget } from "@/lib/shortcuts"

/** On the root of a card, with the bare keys it takes. */
export const CARD_KEYS = "data-card-keys"

const DIALOG = '[role="dialog"], [role="alertdialog"]'

/**
 * True when a bare key is for the card at `root`: focus is in it, or it is the last such card on
 * the page and focus is in no other. Not while the owner types, nor while a layer the card is not
 * in stands over it. A layer it is in, such as full size, is fine.
 */
export function isKeyForCard(
  event: KeyboardEvent,
  root: Element | null
): boolean {
  if (root === null || event.defaultPrevented) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  if ([...document.querySelectorAll(DIALOG)].some((el) => !el.contains(root)))
    return false
  const focused = document.activeElement?.closest(`[${CARD_KEYS}]`)
  if (focused) return focused === root
  return [...document.querySelectorAll(`[${CARD_KEYS}]`)].at(-1) === root
}
