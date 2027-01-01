"use client"

import * as React from "react"

import type {
  CoreApiRoutines,
  GateRoutine,
  GateRoutinesView,
} from "@eido/schemas"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useWorkChanged } from "@/hooks/use-work-changed"
import type { ViewLoad } from "@/lib/owner-settings"
import {
  declineRoutine,
  loadMailAccounts,
  loadRoutines,
  loadRuns,
  saveRoutines,
  type MailAccount,
  type RoutinesSave,
} from "@/lib/routines/api"
import { deviceTimezone } from "@/lib/routines/dates"

/** A new list made from the one in force, or undefined when the owner has to look at that first. */
export type ListChange = (
  routines: readonly GateRoutine[]
) => GateRoutine[] | undefined

/** What the cards of the routines work with once the gate's list is there. */
export type Routines = {
  view: GateRoutinesView
  /** Undefined while core has not said, null when it did not answer. */
  runs: CoreApiRoutines | null | undefined
  /** The owner's time zone, or this device's until core says it. */
  timezone: string
  /** Undefined while they load, null when nobody says which there are. */
  accounts: readonly MailAccount[] | null | undefined
  /** Reads everything again, behind what is on screen. */
  refresh: () => void
  /**
   * Puts in force what `change` makes of the list there is. Without an answer from it nothing is
   * sent, and the save is stale.
   */
  save: (change: ListChange) => Promise<RoutinesSave>
  /** Takes a suggestion away; false when that was not recorded. */
  decline: (id: string) => Promise<boolean>
}

type Load =
  | { status: "loading" }
  | Exclude<ViewLoad<never>, { status: "ready" }>
  | { status: "ready"; routines: Routines }

/**
 * The routines, read from the gate, with what core says of their runs and the accounts an email can
 * go from. They are read again when the owner comes back, after a save anywhere and once something
 * that waited was decided: a run says whether it still waits.
 */
export function useRoutines(): { load: Load; retry: () => void } {
  const [load, setLoad] = React.useState<
    ViewLoad<GateRoutinesView> | { status: "loading" }
  >({ status: "loading" })
  const [runs, setRuns] = React.useState<CoreApiRoutines | null>()
  const [accounts, setAccounts] = React.useState<
    readonly MailAccount[] | null
  >()
  const [attempt, setAttempt] = React.useState(0)
  /** Counts the lists sent, so that a read from before one is not taken for what is in force. */
  const sent = React.useRef(0)

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const before = sent.current
    loadRoutines(signal).then(
      (next) => {
        if (sent.current !== before) return
        // A read that fails behind the list leaves it, and what is being written, on screen.
        setLoad((current) =>
          current.status === "ready" && next.status !== "ready" ? current : next
        )
      },
      () => {
        // Aborted on unmount; nothing to show.
      }
    )
    void loadRuns(signal).then((next) => {
      if (!signal.aborted) setRuns((current) => next ?? current ?? null)
    })
    void loadMailAccounts(signal).then((next) => {
      if (!signal.aborted) setAccounts((current) => next ?? current ?? null)
    })
    return () => controller.abort()
  }, [attempt])
  const readAgain = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(readAgain)
  const changed = useSettingsChanged(readAgain)
  const workChanged = useWorkChanged(readAgain)

  const retry = React.useCallback(() => {
    setLoad({ status: "loading" })
    setRuns(undefined)
    readAgain()
  }, [readAgain])

  if (load.status !== "ready") return { load, retry }
  const { view } = load

  /** Shows a list the gate just sent, and has core say when its routines run. */
  const adopt = (next: GateRoutinesView) => {
    sent.current += 1
    setLoad({ status: "ready", view: next })
    readAgain()
    changed()
  }
  /** Sends the list that `change` makes of this one, and once more over a newer one it can read. */
  const send = async (
    change: ListChange,
    over: GateRoutinesView,
    again: boolean
  ): Promise<RoutinesSave> => {
    const routines = change(over.routines.map(({ routine }) => routine))
    if (routines === undefined) return { status: "stale", view: over }
    const outcome = await saveRoutines({ routines, replaces: over.hash })
    return again && outcome.status === "stale" && outcome.view.verified
      ? send(change, outcome.view, false)
      : outcome
  }
  const settled = (outcome: RoutinesSave): RoutinesSave => {
    if (outcome.status === "saved" || outcome.status === "stale")
      adopt(outcome.view)
    // The gate lets go of what waits from a routine that is gone or does something else now.
    if (outcome.status === "saved") workChanged()
    return outcome.status === "unknown"
      ? {
          status: "unknown",
          check: async () => settled(await outcome.check()),
        }
      : outcome
  }
  return {
    retry,
    load: {
      status: "ready",
      routines: {
        view,
        runs,
        timezone: runs?.timezone ?? deviceTimezone(),
        accounts,
        refresh: readAgain,
        save: async (change) => {
          sent.current += 1
          return settled(await send(change, view, true))
        },
        decline: async (id) => {
          sent.current += 1
          const next = await declineRoutine(id)
          if (next !== undefined) adopt(next)
          return next !== undefined
        },
      },
    },
  }
}
