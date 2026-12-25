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
 * each card it opens. If that last one finds another list, the cards on screen are told. Each
 * count also goes to the app's icon and closes the queue's alerts once nothing waits.
 */
function QueueCountProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QueueCount>({ status: "loading" })
  const controller = useRef(new AbortController())

  const known = useRef<string>(undefined)

  const count = useCallback((onOther?: () => void) => {
    controller.current.abort()
    const next = new AbortController()
    controller.current = next
    void loadQueue(next.signal, { anew: onOther !== undefined }).then(
      (result) => {
        if (next.signal.aborted) return
        if (!result.ok) return setQueue({ status: "unreachable" })
        const now = result.total ?? result.value.length
        const before = known.current
        known.current = JSON.stringify([now, result.value.map(({ id }) => id)])
        void syncQueueAlerts(now)
        setQueue({ status: "ready", count: now })
        if (before !== undefined && before !== known.current) onOther?.()
      }
    )
  }, [])
  // The cards read again by themselves in these cases, so nobody has to be told.
  const again = useCallback(() => count(), [count])
  // They are told of another list with that list at hand, so they do not ask for it once more.
  const other = useWorkChanged(again, { seen: true })
  const refresh = useCallback(() => count(other), [count, other])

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
