import { isTypingTarget } from "@/lib/shortcuts"

/** On the root of a card that takes single keys: the keys, so the shell can leave them to it. */
export const CARD_KEYS = "data-card-keys"
export const QUEUE_KEYS = "j k a c e r s Enter Escape"

const DIALOG = '[role="dialog"], [role="alertdialog"]'

/**
 * Whether a bare key press is meant for this card. Of several cards that take keys, it goes to the
 * one that holds the focus, else to the newest one, which stands last. Never while a dialog the
 * card is not in is open, nor while the owner types.
 */
export function isKeyForCard(event: KeyboardEvent, root: Element | null) {
  if (root === null || event.defaultPrevented) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  if ([...document.querySelectorAll(DIALOG)].some((el) => !el.contains(root)))
    return false
  const cards = [...document.querySelectorAll(`[${CARD_KEYS}]`)]
  const active =
    cards.find((card) => card.contains(document.activeElement)) ?? cards.at(-1)
  return active === root
}
