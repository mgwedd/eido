"use client"

import type * as React from "react"
import { useKeydown } from "@/hooks/use-keydown"
import { isTypingTarget } from "@/lib/shortcuts"

/** On the root of a card, with the bare keys it takes. */
const KEYS = "data-card-keys"

/**
 * True when a bare key is for this card: focus is in it, or it is the last such card on the page
 * and focus is in no other. A dialog over the page takes the keys unless the card is in it.
 */
function takesKey(card: HTMLElement, event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey)
    return false
  if (isTypingTarget(event.target)) return false
  const dialogs = [
    ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
  ]
  if (dialogs.some((dialog) => !dialog.contains(card))) return false
  const focused = document.activeElement?.closest(`[${KEYS}]`)
  if (focused) return focused === card
  return [...document.querySelectorAll(`[${KEYS}]`)].at(-1) === card
}

/**
 * Calls `handler` for the bare keys that are for this card, of which it takes `keys`, such as
 * "j k". Spread what it returns on its root.
 */
export function useCardKeys(
  root: React.RefObject<HTMLElement | null>,
  keys: string,
  handler: (event: KeyboardEvent) => void
): { "data-card-keys": string } {
  useKeydown((event) => {
    if (root.current !== null && takesKey(root.current, event)) handler(event)
  })
  return { [KEYS]: keys }
}
