"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"

import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { loadQueue } from "@/lib/queue/api"
import { syncQueueAlerts } from "@/lib/queue/app-badge"
import type { QueueCount } from "@/lib/queue/badge"

// Outside the provider nothing is known, so nothing is shown.
const QueueCountContext = createContext<QueueCount>({ status: "unreachable" })
// Outside the provider there is no count to refresh.
const RefreshQueueCountContext = createContext<() => void>(() => {})

/**
 * Counts the pending intents on mount, when the owner comes back to the page, when something was
 * decided in a card, and when `useRefreshQueueCount()`'s function is called, as the chat does for
 * each card it opens. If that last one finds another number, the cards on screen are told. Each
 * count also goes to the app's icon and closes the queue's alerts once nothing waits.
 */
function QueueCountProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QueueCount>({ status: "loading" })
  const controller = useRef(new AbortController())

  const known = useRef<number>(undefined)

  const count = useCallback((onOther?: () => void) => {
    controller.current.abort()
    const next = new AbortController()
    controller.current = next
    void loadQueue(next.signal).then((result) => {
      if (next.signal.aborted) return
      if (!result.ok) return setQueue({ status: "unreachable" })
      const now = result.total ?? result.value.length
      const before = known.current
      known.current = now
      void syncQueueAlerts(now)
      setQueue({ status: "ready", count: now })
      if (before !== undefined && before !== now) onOther?.()
    })
  }, [])
  // The cards read again by themselves in these cases, so nobody has to be told.
  const again = useCallback(() => count(), [count])
  const changed = useWorkChanged(again)
  const refresh = useCallback(() => count(changed), [count, changed])

  useEffect(() => {
    again()
    return () => controller.current.abort()
  }, [again])
  useRefreshOnReturn(again)

  return (
    <RefreshQueueCountContext.Provider value={refresh}>
      <QueueCountContext.Provider value={queue}>
        {children}
      </QueueCountContext.Provider>
    </RefreshQueueCountContext.Provider>
  )
}

function useQueueCount(): QueueCount {
  return useContext(QueueCountContext)
}

/** Recounts the pending intents now, in case something came in meanwhile. */
function useRefreshQueueCount(): () => void {
  return useContext(RefreshQueueCountContext)
}

export { QueueCountProvider, useQueueCount, useRefreshQueueCount }
