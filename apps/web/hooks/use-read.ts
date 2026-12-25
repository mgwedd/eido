"use client"

import * as React from "react"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"

/** The session is over: unlock, then come back to this page. */
export function signedOut(): void {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

const isSignedOut = (state: {
  status: string
}): state is { status: "unauthenticated" } => state.status === "unauthenticated"

/**
 * One read shown as a state, made again when the owner comes back. `load` has to be the same
 * function on every render. `refresh` reads again behind what is shown, and a read that fails then
 * leaves it there; `retry` starts over from loading.
 */
export function useRead<S extends { status: string }>(
  load: (signal: AbortSignal) => Promise<S | { status: "unauthenticated" }>
): {
  state: S | { status: "loading" }
  retry: () => void
  refresh: () => void
} {
  const [state, setState] = React.useState<S | { status: "loading" }>({
    status: "loading",
  })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (isSignedOut(next)) return signedOut()
      setState(keepShown<S | { status: "loading" }>(next))
    })
    return () => controller.abort()
  }, [load, attempt])

  const refresh = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(refresh)
  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    refresh()
  }, [refresh])
  return { state, retry, refresh }
}
