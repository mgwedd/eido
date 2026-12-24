"use client"

import * as React from "react"

const MINUTE_MS = 60_000

/** The time, a minute at a time, and at once when the owner comes back to the page. */
export function useNow(): Date {
  const [now, setNow] = React.useState(() => new Date())
  React.useEffect(() => {
    const tick = () => setNow(new Date())
    const timer = setInterval(tick, MINUTE_MS)
    document.addEventListener("visibilitychange", tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [])
  return now
}
