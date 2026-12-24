import { isTypingTarget } from "@/lib/shortcuts"

/** On the root of the card, with the single keys it takes, so the shell can leave those to it. */
export const CARD_KEYS = "data-card-keys"
export const QUEUE_KEYS = "j k a c e r s Enter Escape"

const DIALOG = '[role="dialog"], [role="alertdialog"]'

/**
 * Whether a bare key press can be meant for the card at `root`: not while the owner types, nor
 * while a layer the card is not in stands over it. A layer it is in, such as full size, is fine.
 */
export function isKeyForCard(event: KeyboardEvent, root: Element | null) {
  if (root === null || event.defaultPrevented) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  return [...document.querySelectorAll(DIALOG)].every((el) => el.contains(root))
}
