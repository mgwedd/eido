"use client"

import type * as React from "react"
import { useKeydown } from "@/hooks/use-keydown"
import { CARD_KEYS, isKeyForCard } from "@/lib/card-keys"

/**
 * Calls `handler` for the bare keys that are for this card, of which it takes `keys`, such as
 * "j k". Spread what it returns on its root.
 */
export function useCardKeys(
  root: React.RefObject<HTMLElement | null>,
  keys: string,
  handler: (event: KeyboardEvent) => void
): { [CARD_KEYS]: string } {
  useKeydown((event) => {
    if (isKeyForCard(event, root.current)) handler(event)
  })
  return { [CARD_KEYS]: keys }
}
