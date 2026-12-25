"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { useAdmin } from "@/components/admin-step-up"
import { ReadProblem } from "@/components/day-section"
import { LoadingRows, UNREACHABLE } from "@/components/settings-parts"
import { useOpenThing } from "@/components/things/context"
import { Dot, ThingRow, type Mark } from "@/components/things/marks"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  fromRoutes,
  loadInference,
  outsideUse,
  toRoutes,
  type OutsideUse,
} from "@/lib/admin/inference"
import { heldRoutesDraft } from "@/lib/admin/routes-draft"

type OutsideState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | {
      status: "ready"
      use: OutsideUse
      /** Routes were edited in the full size and wait for a signature. */
      unsigned: boolean
    }

/** What the row says, and its mark. */
function lineOf({ use, unsigned }: { use: OutsideUse; unsigned: boolean }): {
  mark: Mark
  detail: string
} {
  if (unsigned)
    return { mark: "waits", detail: "Your changes are not saved yet" }
  if (use.vendors.length > 0)
    return {
      mark: "so",
      detail: `${use.vendors.join(", ")}, for ${use.kinds} ${use.kinds === 1 ? "kind" : "kinds"} of work`,
    }
  if (use.noKey.length > 0)
    return { mark: "stopped", detail: `${use.noKey.join(", ")} has no key` }
  return { mark: "past", detail: "Off. Everything runs on your Mac" }
}

/** Whether any work may leave this Mac for an outside model, and the way to change it. */
export function OutsideProviders() {
  const { sessionEnded } = useAdmin()
  const open = useOpenThing()
  const [state, setState] = React.useState<OutsideState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const ended = React.useRef(sessionEnded)
  React.useEffect(() => {
    ended.current = sessionEnded
  })

  React.useEffect(() => {
    const controller = new AbortController()
    void loadInference(controller.signal).then((outcome) => {
      if (controller.signal.aborted) return
      if (outcome.kind === "expired") ended.current()
      else if (outcome.kind === "ok") {
        const saved = fromRoutes(outcome.value.routes)
        setState({
          status: "ready",
          use: outsideUse(saved, outcome.value.capabilities),
          unsigned: heldRoutesDraft(toRoutes(saved)) !== null,
        })
      } else
        setState(
          keepShown<OutsideState>({
            status: outcome.kind === "unreachable" ? "unreachable" : "error",
          })
        )
    })
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))
  useSettingsChanged(() => setAttempt((n) => n + 1))

  if (state.status === "loading")
    return <LoadingRows label="Loading outside providers…" count={1} />
  if (state.status !== "ready")
    return (
      <ReadProblem
        text={
          state.status === "unreachable"
            ? UNREACHABLE
            : "The outside providers could not be read."
        }
        onRetry={() => setAttempt((n) => n + 1)}
      />
    )
  const { mark, detail } = lineOf(state)
  return (
    <ThingRow
      mark={<Dot mark={mark} />}
      title="Outside providers"
      detail={detail}
    >
      <Button
        variant="outline"
        aria-label="Change outside providers"
        className="min-h-11"
        onClick={() => open("model", {}, { full: true })}
      >
        Change
      </Button>
    </ThingRow>
  )
}
