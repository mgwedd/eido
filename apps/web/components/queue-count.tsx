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
import { loadQueue } from "@/lib/queue/api"
import { syncQueueAlerts } from "@/lib/queue/app-badge"
import type { QueueCount } from "@/lib/queue/badge"

// Outside the provider nothing is known, so nothing is shown.
const QueueCountContext = createContext<QueueCount>({ status: "unreachable" })
// Outside the provider there is no count to refresh.
const RefreshQueueCountContext = createContext<() => void>(() => {})

/**
 * Counts the pending intents on mount, when the owner comes back to the page and when
 * `useRefreshQueueCount()`'s function is called, as the chat does for each card it opens. Each count also goes to the app's
 * icon and closes the queue's alerts once nothing waits.
 */
function QueueCountProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QueueCount>({ status: "loading" })
  const controller = useRef(new AbortController())

  const refresh = useCallback(() => {
    controller.current.abort()
    const next = new AbortController()
    controller.current = next
    void loadQueue(next.signal).then((result) => {
      if (next.signal.aborted) return
      if (result.ok) void syncQueueAlerts(result.total ?? result.value.length)
      setQueue(
        result.ok
          ? { status: "ready", count: result.total ?? result.value.length }
          : { status: "unreachable" }
      )
    })
  }, [])

  useEffect(() => {
    refresh()
    return () => controller.current.abort()
  }, [refresh])
  useRefreshOnReturn(refresh)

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

/** Recounts the pending intents now, for the code that has just changed them. */
function useRefreshQueueCount(): () => void {
  return useContext(RefreshQueueCountContext)
}

export { QueueCountProvider, useQueueCount, useRefreshQueueCount }
