"use client"

import * as React from "react"
import { useQueueCount } from "@/components/queue-count"

/** Calls `refresh` when the number of waiting approvals changes: one was decided in another card. */
export function useQueueChange(refresh: () => void): void {
  const queue = useQueueCount()
  const count = queue.status === "ready" ? queue.count : null
  const seen = React.useRef(count)
  React.useEffect(() => {
    if (count === null) return
    if (seen.current !== null && seen.current !== count) refresh()
    seen.current = count
  }, [count, refresh])
}
