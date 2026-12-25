import { FULL_SIZE_ATTRIBUTE, isTypingTarget } from "@/lib/shortcuts"

/** On the root of a card, with the bare keys it takes. */
export const CARD_KEYS = "data-card-keys"

const DIALOG = '[role="dialog"], [role="alertdialog"]'
/** What the chat draws around a card, which has the focus when the owner opened it. */
const FRAME = `[data-thing], [${FULL_SIZE_ATTRIBUTE}]`

/** Keys that only move through a list: they decide nothing, so they need no focus. */
const MOVES: ReadonlySet<string> = new Set(["j", "k"])

/** Whether the focus is in the card at `root`, or on the frame around it. */
export function hasFocus(root: Element): boolean {
  const focused = document.activeElement
  return (
    focused !== null &&
    (root.contains(focused) ||
      (focused.matches(FRAME) && focused.contains(root)))
  )
}

/**
 * Whether the card at `root` may move the focus after an answer came: the owner may have gone on
 * to something else meanwhile. The part that had the focus is often gone by then, which leaves
 * nothing focused.
 */
export function mayTakeFocus(root: Element | null): boolean {
  const { activeElement } = document
  return (
    activeElement === null ||
    activeElement === document.body ||
    (root !== null && hasFocus(root))
  )
}

/**
 * True when a bare key is for the card at `root`: focus is in it. A card can open by itself while
 * the owner types ahead, so without focus only `MOVES` count, and only for the last such card on
 * the page. Not while the owner types, nor while a layer the card is not in stands over it. A layer
 * it is in, such as full size, is fine.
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
  if (hasFocus(root)) return true
  return (
    MOVES.has(event.key) &&
    !document.activeElement?.closest(`[${CARD_KEYS}]`) &&
    [...document.querySelectorAll(`[${CARD_KEYS}]`)].at(-1) === root
  )
}
