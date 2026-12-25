"use client"

import { usePathname } from "next/navigation"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"

import { Badge } from "@eido/ui/components/badge"
import { Skeleton } from "@eido/ui/components/skeleton"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { loadQueue } from "@/lib/queue/api"
import { syncQueueAlerts } from "@/lib/queue/app-badge"
import { badgeText, type QueueCount } from "@/lib/queue/badge"

// Outside the provider nothing is known, so nothing is shown.
const QueueCountContext = createContext<QueueCount>({ status: "unreachable" })
// Outside the provider there is no count to refresh.
const RefreshQueueCountContext = createContext<() => void>(() => {})

/**
 * Counts the pending intents on mount, on every navigation, when the owner comes back to the
 * page and when `useRefreshQueueCount()`'s function is called. Each count also goes to the app's
 * icon and closes the queue's alerts once nothing waits.
 */
function QueueCountProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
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
  }, [pathname, refresh])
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

/** The pill in the desktop sidebar. */
function QueuePill({ queue }: { queue: QueueCount }) {
  if (queue.status === "loading")
    return <Skeleton aria-hidden className="ml-auto h-5 w-6" />
  if (queue.status === "unreachable") return null
  const text = badgeText(queue.count)
  if (!text) return null
  return (
    <Badge aria-hidden variant="secondary" className="ml-auto">
      {text}
    </Badge>
  )
}

/** The count beside the label on the phone tab bar: "Queue · 3". */
function QueueTabCount({ queue }: { queue: QueueCount }) {
  if (queue.status === "loading")
    return <Skeleton aria-hidden className="h-2.5 w-3" />
  if (queue.status === "unreachable") return null
  const text = badgeText(queue.count)
  return text ? <span aria-hidden>· {text}</span> : null
}

export {
  QueueCountProvider,
  QueuePill,
  QueueTabCount,
  useQueueCount,
  useRefreshQueueCount,
}
