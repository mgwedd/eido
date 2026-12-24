"use client"

import { usePathname } from "next/navigation"
import * as React from "react"

import { loadMailCount } from "@/lib/mail/api"
import type { QueueCount } from "@/lib/queue/badge"

// Outside the provider nothing is known, so nothing is shown.
const MailCountContext = React.createContext<QueueCount>({
  status: "unreachable",
})
// Outside the provider there is no count to refresh.
const RefreshMailCountContext = React.createContext<() => void>(() => {})

/**
 * Counts the mail that needs a reply on mount, on every navigation, when the window regains
 * focus and when `useRefreshMailCount()`'s function is called.
 */
export function MailCountProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const [mail, setMail] = React.useState<QueueCount>({ status: "loading" })
  const controller = React.useRef(new AbortController())

  const refresh = React.useCallback(() => {
    controller.current.abort()
    const next = new AbortController()
    controller.current = next
    void loadMailCount(next.signal).then((answer) => {
      if (next.signal.aborted) return
      setMail(
        answer.ok
          ? { status: "ready", count: answer.value.needsReply }
          : { status: "unreachable" }
      )
    })
  }, [])

  React.useEffect(() => {
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      window.removeEventListener("focus", refresh)
      controller.current.abort()
    }
  }, [pathname, refresh])

  return (
    <RefreshMailCountContext.Provider value={refresh}>
      <MailCountContext.Provider value={mail}>
        {children}
      </MailCountContext.Provider>
    </RefreshMailCountContext.Provider>
  )
}

export function useMailCount(): QueueCount {
  return React.useContext(MailCountContext)
}

/** Recounts now, for the code that has just answered or closed something. */
export function useRefreshMailCount(): () => void {
  return React.useContext(RefreshMailCountContext)
}
