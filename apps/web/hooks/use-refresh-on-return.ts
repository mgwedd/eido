"use client"

import * as React from "react"
import { useReachability } from "@/components/reachability"
import {
  backendsDown,
  isDown,
  subscribeBackends,
  type BackendsDown,
} from "@/lib/backends"
import { serviceWorkers } from "@/lib/service-worker"

/** What the service worker posts to a window it brings forward (public/sw.js). */
export const REFRESH_MESSAGE = "eido:refresh"

/** Coming back this soon after the last read shows what is already there. */
const QUIET_MS = 30_000
/** One return can fire a message, a focus and a visibility change; they count as one. */
const SAME_RETURN_MS = 1_000

/**
 * Calls `refresh` when the owner comes back to the page: it becomes visible, it gets focus, a
 * tapped notification brings it forward, the Mac can be reached again, or core or the gate answers
 * again after being down. Mounting counts as the first read. A plain return within 30 s of the last one is ignored; a tap and a reconnection
 * never are, since they say something changed or the last read may have failed.
 *
 * While `paused` nothing is refreshed: a passkey sheet closing also gives focus. A tap or a
 * reconnection that came meanwhile is honoured when the pause ends.
 */
export function useRefreshOnReturn(
  refresh: () => void,
  { paused = false }: { paused?: boolean } = {}
): void {
  const reachability = useReachability()
  const latest = React.useRef({ refresh, paused })
  const last = React.useRef(0)
  const missed = React.useRef(false)

  const come = React.useCallback((certain: boolean) => {
    if (latest.current.paused) {
      missed.current ||= certain
      return
    }
    const since = Date.now() - last.current
    if (since < (certain ? SAME_RETURN_MS : QUIET_MS)) return
    last.current = Date.now()
    latest.current.refresh()
  }, [])

  React.useEffect(() => {
    latest.current = { refresh, paused }
    if (paused || !missed.current) return
    missed.current = false
    come(true)
  }, [refresh, paused, come])

  React.useEffect(() => {
    last.current = Date.now()
    const onFocus = () => come(false)
    const onVisible = () => {
      if (document.visibilityState === "visible") come(false)
    }
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.data === REFRESH_MESSAGE) come(true)
    }
    const worker = serviceWorkers()
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onVisible)
    worker?.addEventListener("message", onMessage)
    return () => {
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onVisible)
      worker?.removeEventListener("message", onMessage)
    }
  }, [come])

  const before = React.useRef(reachability)
  React.useEffect(() => {
    if (before.current === "unreachable" && reachability === "reachable")
      come(true)
    before.current = reachability
  }, [reachability, come])

  React.useEffect(() => {
    let was: BackendsDown = backendsDown()
    return subscribeBackends(() => {
      const now = backendsDown()
      const back = (["core", "gate"] as const).some(
        (backend) => isDown(was, backend) && !isDown(now, backend)
      )
      was = now
      if (back) come(true)
    })
  }, [come])
}

/** For a page that is not read again on every return: only its error is, so it does not stay. */
export function useRetryOnReturn(failed: boolean, retry: () => void): void {
  useRefreshOnReturn(() => {
    if (failed) retry()
  })
}

const FAILED: ReadonlySet<string> = new Set(["error", "offline", "unreachable"])

/**
 * The state after a read, for a list that is read again behind what it shows: a read that fails
 * leaves the rows on screen, and only a list with nothing to show yet says it failed.
 */
export function keepShown<S extends { status: string }>(
  next: S
): (current: S) => S {
  return (current) =>
    FAILED.has(next.status) &&
    current.status !== "loading" &&
    !FAILED.has(current.status)
      ? current
      : next
}
