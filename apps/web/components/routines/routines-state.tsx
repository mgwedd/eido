"use client"

import * as React from "react"

import { SignInLink } from "@/components/access/access-bar"
import { LoadFailed, LoadingRows } from "@/components/list-parts"
import type { Routines, useRoutines } from "@/hooks/use-routines"

/** What is there before the routines are: they load, the session ended, or nobody answered. */
export function RoutinesState({
  load,
  onRetry,
}: {
  load: Exclude<ReturnType<typeof useRoutines>["load"], { status: "ready" }>
  onRetry: () => void
}) {
  switch (load.status) {
    case "loading":
      return <LoadingRows label="Loading your routines…" rows={3} />
    case "expired":
      return (
        <div className="flex flex-wrap items-center gap-x-3">
          <p role="alert" className="text-sm">
            Your session ended.
          </p>
          <SignInLink />
        </div>
      )
    case "unreachable":
      return (
        <LoadFailed
          message="Eido on your Mac did not answer. Check that Tailscale is connected."
          onRetry={onRetry}
        />
      )
    case "error":
      return (
        <LoadFailed
          message="Your routines could not be read."
          onRetry={onRetry}
        />
      )
  }
}

/** Said wherever something can be saved, since saving then starts a new list. */
export function Unverified({ view }: Pick<Routines, "view">) {
  if (view.verified) return null
  return (
    <p role="alert" className="text-sm text-destructive">
      Eido could not read your saved routines, so only the morning brief runs.
      Saving one here starts a new list.
    </p>
  )
}
