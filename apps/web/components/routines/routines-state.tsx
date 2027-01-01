"use client"

import * as React from "react"

import { SignInLink } from "@/components/access/access-bar"
import { ProblemLine } from "@/components/trace-lines"
import { ReadProblem } from "@/components/day-section"
import { LoadingRows } from "@/components/list-parts"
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
        <ReadProblem
          text="eido on your Mac did not answer. Check that Tailscale is connected."
          onRetry={onRetry}
        />
      )
    case "error":
      return (
        <ReadProblem
          text="Your routines could not be read."
          onRetry={onRetry}
        />
      )
  }
}

/** Said wherever something can be saved, since saving then starts a new list. */
export function Unverified({ view }: Pick<Routines, "view">) {
  if (view.verified) return null
  return (
    <ProblemLine>
      eido could not read your saved routines, so only the morning brief runs.
      Saving one here starts a new list.
    </ProblemLine>
  )
}
