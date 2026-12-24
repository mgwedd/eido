"use client"

import * as React from "react"

/**
 * Keeps a keyboard or screen-reader user in the card when the control they used goes away with
 * what it did: the focus moves to the heading of what took its place (`data-focus`), else to the
 * card. It never takes the focus from somewhere the owner put it.
 */
export function useKeptFocus() {
  const card = React.useRef<HTMLDivElement>(null)
  const inside = React.useRef(false)
  React.useEffect(() => {
    const root = card.current
    const { activeElement } = document
    if (root === null || !inside.current) return
    if (activeElement !== document.body && activeElement !== root) return
    const next = root.querySelector<HTMLElement>("[data-focus]") ?? root
    if (next !== activeElement) next.focus()
  })
  return {
    ref: card,
    onFocusCapture: () => {
      inside.current = true
    },
    onBlurCapture: (event: React.FocusEvent) => {
      const { target } = event
      queueMicrotask(() => {
        // A control that is gone or switched off was not left by the owner.
        if (!target.isConnected || target.matches(":disabled")) return
        if (card.current?.contains(document.activeElement) !== true)
          inside.current = false
      })
    },
  }
}
