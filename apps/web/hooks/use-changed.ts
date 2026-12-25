"use client"

import * as React from "react"

/** Who hears of one kind of change. `from` is what the one who made it says of where it was made. */
export type Hearers<From> = Set<(from: From) => void>

/**
 * `hear` is called when another one says that something changed; the answer is what to call to say
 * it. Whoever says it is not told, because it knows already.
 */
export function useChanged<From>(
  hearers: Hearers<From>,
  hear: (from: From) => void
): (from: From) => void {
  const latest = React.useRef(hear)
  React.useEffect(() => {
    latest.current = hear
  })
  const own = React.useCallback((from: From) => latest.current(from), [])
  React.useEffect(() => {
    hearers.add(own)
    return () => {
      hearers.delete(own)
    }
  }, [hearers, own])
  return React.useCallback(
    (from: From) => {
      for (const other of [...hearers]) if (other !== own) other(from)
    },
    [hearers, own]
  )
}
