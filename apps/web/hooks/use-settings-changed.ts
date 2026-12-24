"use client"

import * as React from "react"

const readers = new Set<() => void>()

/**
 * A card and its full size can both be on screen. `read` is called after a save in another one;
 * the answer is what to call after a save in this one, which has what it saved already.
 */
export function useSettingsChanged(read: () => void): () => void {
  const latest = React.useRef(read)
  React.useEffect(() => {
    latest.current = read
  })
  const own = React.useCallback(() => latest.current(), [])
  React.useEffect(() => {
    readers.add(own)
    return () => {
      readers.delete(own)
    }
  }, [own])
  return React.useCallback(() => {
    for (const other of [...readers]) if (other !== own) other()
  }, [own])
}
