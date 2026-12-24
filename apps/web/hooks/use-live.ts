"use client"

import * as React from "react"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import type { GateOutcome } from "@/lib/admin/gate"

/** Why there is nothing to show: signed out, nobody answers, or an answer nobody can read. */
export type LiveFailure = "expired" | "away" | "mac-away" | "error"

/**
 * What a card knows from the gate. Once something was read it stays on screen while later reads
 * miss: `missedSince` says from when, so a restart does not look like a fault. `at` is when it was
 * read.
 */
export type Live<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; at: number; missedSince: number | null }
  | { status: "failed"; why: LiveFailure; since: number }

/** A read that hangs counts as no answer; a half-started server can keep a request open. */
const READ_LIMIT_MS = 20_000
const GENTLE_MAX_MS = 20_000

/** Waits a little longer after each read: 4 s at first, never more than 20 s. */
export const gentle = (tries: number): number =>
  Math.min(GENTLE_MAX_MS, Math.round(4_000 * 1.25 ** tries))

const PROXY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504])

export function failureOf(
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>
): LiveFailure {
  if (outcome.kind === "expired" || outcome.kind === "step-up") return "expired"
  if (outcome.kind === "unreachable") return "away"
  if (outcome.kind !== "refused") return "error"
  if (outcome.code === "supervisor_unavailable") return "mac-away"
  // Tailscale answers for a server that is down with one of these and no JSON.
  return outcome.code === "unknown" && PROXY_STATUSES.has(outcome.status)
    ? "away"
    : "error"
}

export function afterOutcome<T>(
  before: Live<T>,
  outcome: GateOutcome<T>,
  now: number
): Live<T> {
  if (outcome.kind === "ok")
    return { status: "ready", value: outcome.value, at: now, missedSince: null }
  const why = failureOf(outcome)
  if (why === "expired" || before.status !== "ready")
    return {
      status: "failed",
      why,
      since: before.status === "failed" ? before.since : now,
    }
  return { ...before, missedSince: before.missedSince ?? now }
}

const subscribeVisible = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange)
  return () => document.removeEventListener("visibilitychange", onChange)
}
const isVisible = () => document.visibilityState === "visible"

/**
 * Reads from the gate, again when the owner comes back, and again after `wait` milliseconds for as
 * long as `wait` gives a number and the page is visible. `onRead` runs with each good answer.
 * `read` must keep its identity between renders.
 */
export function useLive<T>(
  read: (signal: AbortSignal) => Promise<GateOutcome<T>>,
  wait: (live: Live<T>, tries: number) => number | null,
  onRead?: (value: T) => void
): { live: Live<T>; reading: boolean; refresh: () => void } {
  const [live, setLive] = React.useState<Live<T>>({ status: "loading" })
  const [round, setRound] = React.useState({ n: 0, tries: 0 })
  const [settled, setSettled] = React.useState(-1)
  const visible = React.useSyncExternalStore(
    subscribeVisible,
    isVisible,
    () => true
  )
  const heard = React.useRef(onRead)
  React.useEffect(() => {
    heard.current = onRead
  })

  React.useEffect(() => {
    const controller = new AbortController()
    let over = false
    const settle = (outcome: GateOutcome<T>) => {
      if (over) return
      over = true
      const now = Date.now()
      if (outcome.kind === "ok") heard.current?.(outcome.value)
      setLive((before) => afterOutcome(before, outcome, now))
      setSettled(round.n)
    }
    const limit = setTimeout(() => {
      settle({ kind: "unreachable" })
      controller.abort()
    }, READ_LIMIT_MS)
    read(controller.signal)
      .then(settle, () => undefined)
      .finally(() => clearTimeout(limit))
    return () => {
      over = true
      clearTimeout(limit)
      controller.abort()
    }
  }, [read, round.n])

  const ms = settled === round.n ? wait(live, round.tries) : null
  React.useEffect(() => {
    if (ms === null || !visible) return
    const timer = setTimeout(
      () => setRound(({ n, tries }) => ({ n: n + 1, tries: tries + 1 })),
      ms
    )
    return () => clearTimeout(timer)
  }, [ms, visible, round.n])

  const refresh = React.useCallback(
    () => setRound(({ n }) => ({ n: n + 1, tries: 0 })),
    []
  )
  useRefreshOnReturn(refresh)
  return { live, reading: settled !== round.n, refresh }
}

const MAX_TIMER_MS = 2 ** 31 - 1

/** True once `ms` have passed since `since`; false while there is no `since`. */
export function useLate(since: number | null, ms: number): boolean {
  const [late, setLate] = React.useState(false)
  React.useEffect(() => {
    if (since === null) return
    const left = Math.max(0, since + ms - Date.now())
    const timer = setTimeout(() => setLate(true), Math.min(left, MAX_TIMER_MS))
    return () => {
      clearTimeout(timer)
      setLate(false)
    }
  }, [since, ms])
  return late
}
