"use client"

import * as React from "react"

/** Longer than a double press takes, on a key or with a finger. */
export const SECOND_PRESS_MS = 700

/**
 * Whether what came up by itself has stood there for a moment. A second press on what stood there
 * before would else decide it unread. `what` names what is shown; null when the owner opened it,
 * which needs no wait.
 */
export function useSecondPressOver(what: string | null): boolean {
  const [stood, setStood] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (what === null) return
    const timer = setTimeout(() => setStood(what), SECOND_PRESS_MS)
    return () => clearTimeout(timer)
  }, [what])
  return what === null || stood === what
}
