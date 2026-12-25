"use client"

import * as React from "react"

import type { StackUpdate } from "@eido/schemas"
import { gentle, useLive, type Live } from "@/hooks/use-live"
import { loadUpdate, markSeen } from "@/lib/update/update"
import {
  asked,
  followDelay,
  followHere,
  forgetRun,
  remembered,
  rememberRun,
  takeAnswer,
  type Watch,
} from "@/lib/update/watch"

const LOOKING_MS = 2_000

const isFollowing = (watch: Watch): boolean =>
  watch.kind === "asked" || watch.kind === "running"

/**
 * What the Mac says about updates, and the update being followed from this page. eido is away for a
 * part of it, so misses are expected then. `reload` runs once, when the new version is in and this
 * page is still the old one.
 */
export function useUpdate(reload: () => void): {
  live: Live<StackUpdate>
  watch: Watch
  refresh: () => void
  /** The owner signed: follow what the Mac makes of it. */
  follow: (update: StackUpdate) => void
} {
  const [watch, setWatch] = React.useState<Watch>(() => remembered(Date.now()))
  // The same value for the reads, which outlive a render.
  const current = React.useRef(watch)
  const loadNew = React.useRef(reload)
  React.useEffect(() => {
    loadNew.current = reload
  })
  const put = React.useCallback((next: Watch) => {
    current.current = next
    setWatch(next)
    if (isFollowing(next)) rememberRun(Date.now())
    else forgetRun()
  }, [])
  const following = isFollowing(watch)
  React.useEffect(() => (following ? followHere() : undefined), [following])

  const read = React.useCallback(
    async (signal: AbortSignal) => {
      const outcome = await loadUpdate(signal)
      // An answer this page cannot read, in the middle of an update, comes from the new version.
      if (outcome.kind === "invalid" && current.current.kind === "running") {
        put({ kind: "none" })
        loadNew.current()
      }
      return outcome
    },
    [put]
  )
  const { live, refresh } = useLive(
    read,
    (now, tries) => {
      if (now.status === "failed" && now.why === "expired") return null
      if (following) return followDelay(tries)
      if (now.status === "failed") return gentle(tries)
      if (now.status !== "ready") return null
      if (now.missedSince !== null) return gentle(tries)
      return now.value.looking ? LOOKING_MS : null
    },
    (update) => {
      const next = takeAnswer(current.current, update)
      put(next.watch)
      if (next.reload) loadNew.current()
      else if (next.watch.kind === "ended" && update.last?.seen === false)
        void markSeen()
    }
  )
  const follow = React.useCallback(
    (update: StackUpdate) => {
      put(asked(update))
      refresh()
    },
    [put, refresh]
  )
  return { live, watch, refresh, follow }
}
