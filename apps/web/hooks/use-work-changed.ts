"use client"

import * as React from "react"
import { useThingContent } from "@/components/things/context"
import { useChanged, type Hearers } from "@/hooks/use-changed"
import { forgetQueue } from "@/lib/queue/api"

/** Several changes this close together are read once. */
export const WORK_CHANGED_MS = 100

type Content = React.RefObject<HTMLElement | null> | null

const readers: Hearers<Content> = new Set()

const NOTHING = () => undefined

/** The keyboard is on something in the card, and not on the card itself. */
function inHand(content: Content): boolean {
  const card = content?.current ?? null
  const at = document.activeElement
  return card !== null && at !== card && card.contains(at)
}

/**
 * Something that waited for the owner was decided, sent, undone or paid. `read` is called when that
 * happened somewhere else; the answer is what to call when it happened here.
 *
 * A card the owner is in, with the keyboard on something in it, is not read again under their
 * hands: that comes once they leave it. A change made in the same card is read at once. While
 * `paused` nothing is read, and it is made up for after.
 *
 * What was read of the waiting list before the change is not used any more, except with `seen`: the
 * change was seen in the list itself, just now.
 */
export function useWorkChanged(
  read: () => void = NOTHING,
  { paused = false, seen = false }: { paused?: boolean; seen?: boolean } = {}
): () => void {
  const content = useThingContent()
  const latest = React.useRef({ read, paused })
  const due = React.useRef<"no" | "later" | "now">("no")
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)

  const come = React.useCallback(() => {
    const mayRead = () =>
      due.current !== "no" &&
      !latest.current.paused &&
      (due.current === "now" || !inHand(content))
    if (timer.current !== undefined || !mayRead()) return
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (!mayRead()) return
      due.current = "no"
      latest.current.read()
    }, WORK_CHANGED_MS)
  }, [content])

  React.useEffect(() => {
    latest.current = { read, paused }
    come()
  }, [read, paused, come])
  React.useEffect(() => {
    document.addEventListener("focusin", come)
    document.addEventListener("focusout", come)
    return () => {
      document.removeEventListener("focusin", come)
      document.removeEventListener("focusout", come)
      clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [come])

  const tell = useChanged(readers, (from) => {
    if (from !== null && from === content) due.current = "now"
    else if (due.current === "no") due.current = "later"
    come()
  })
  return React.useCallback(() => {
    if (!seen) forgetQueue()
    tell(content)
  }, [tell, content, seen])
}
