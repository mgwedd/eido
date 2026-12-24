"use client"

import * as React from "react"

/** A value once it has stayed the same for a while, so a drag is not told step by step. */
export function useSettled<T>(value: T, afterMs: number): T {
  const [settled, setSettled] = React.useState(value)
  React.useEffect(() => {
    const timer = setTimeout(() => setSettled(value), afterMs)
    return () => clearTimeout(timer)
  }, [value, afterMs])
  return settled
}
