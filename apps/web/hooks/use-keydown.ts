"use client"

import * as React from "react"
import { useThingActive } from "@/components/things/context"

/**
 * Calls `handler` for every key press on the window; always the latest handler. Inside a card of
 * the chat only the active card hears keys, so two open cards never act on one press.
 */
export function useKeydown(handler: (event: KeyboardEvent) => void): void {
  const active = useThingActive()
  const latest = React.useRef(handler)
  React.useEffect(() => {
    latest.current = handler
  })
  React.useEffect(() => {
    if (!active) return
    const listener = (event: KeyboardEvent) => latest.current(event)
    window.addEventListener("keydown", listener)
    return () => window.removeEventListener("keydown", listener)
  }, [active])
}
