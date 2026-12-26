"use client"

import * as React from "react"

/** What the person last did here: nothing, only being in it, asking the Mac, or moving on. */
type Presence = "away" | "here" | "asked" | "moved"

/**
 * Keeps the keyboard, and a screen reader, in a card whose content makes way for other content:
 * the button that was pressed is gone then, and the browser would start again at the top of the
 * page. `shown` names what is on screen. When it changes, the heading gets the focus, unless the
 * person was never in the card or has gone on elsewhere. The page scrolls for it only when the
 * person moved on themselves, never for something that came by itself.
 */
export function useHeadingFocus(shown: string): {
  box: {
    ref: React.RefObject<HTMLDivElement | null>
    onFocus: React.FocusEventHandler
    onBlur: React.FocusEventHandler
  }
  heading: React.RefObject<HTMLHeadingElement | null>
  /** Before what is on screen changes: the person moved on, or asked for what will change it. */
  tell: (did: "asked" | "moved") => void
} {
  const ref = React.useRef<HTMLDivElement>(null)
  const heading = React.useRef<HTMLHeadingElement>(null)
  const presence = React.useRef<Presence>("away")
  const before = React.useRef(shown)
  React.useEffect(() => {
    if (before.current === shown) return
    before.current = shown
    const did = presence.current
    if (did === "away") return
    presence.current = "here"
    const now = document.activeElement
    const lost = now === null || now === document.body
    if (lost || (did !== "here" && ref.current?.contains(now) === true))
      heading.current?.focus({ preventScroll: did !== "moved" })
  }, [shown])

  const tell = React.useCallback((did: "asked" | "moved") => {
    presence.current = did
  }, [])
  const onFocus = React.useCallback(() => {
    if (presence.current === "away") presence.current = "here"
  }, [])
  const onBlur = React.useCallback((event: React.FocusEvent) => {
    // Another window took the focus, such as Terminal: the browser gives it back here.
    if (document.activeElement !== event.target) presence.current = "away"
  }, [])
  return { box: { ref, onFocus, onBlur }, heading, tell }
}
