"use client"

import * as React from "react"

import type { GateRoutinesView } from "@eido/schemas"
import type { BarNotice } from "@/components/access/access-bar"
import type { ListChange, Routines } from "@/hooks/use-routines"
import type { RoutinesSave } from "@/lib/routines/api"

/** One save at a time, and what it came to. */
export type RoutineSaver = {
  busy: boolean
  notice: BarNotice | null
  say: (notice: BarNotice | null) => void
  /** Puts in force what `change` makes of the list. */
  save: (
    change: ListChange,
    then: {
      /** What is said once it is in force. */
      said: string
      /** Runs once it is, before that shows. */
      done?: () => void
      /** Runs when another list is in force instead, once that was said. */
      stale?: (view: GateRoutinesView) => void
    }
  ) => Promise<void>
}

export function useRoutineSave({ save }: Pick<Routines, "save">): RoutineSaver {
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  return {
    busy,
    notice,
    say: setNotice,
    save: async (change, { said, done, stale }) => {
      const settle = (outcome: RoutinesSave): void => {
        switch (outcome.status) {
          case "saved":
            done?.()
            return setNotice({ role: "status", text: said })
          case "stale":
            setNotice({
              role: "alert",
              text: "Your routines changed somewhere else, so this was not saved. What you wrote is still here. Look at it and try again.",
            })
            return stale?.(outcome.view)
          case "expired":
            return setNotice({
              role: "alert",
              text: "Your session ended. Nothing changed.",
              signIn: true,
            })
          case "unknown":
            return setNotice({
              role: "alert",
              text: "No answer from your Mac. This may or may not be saved.",
              action: {
                label: "Check",
                run: async () => settle(await outcome.check()),
              },
            })
          case "failed":
            return setNotice({ role: "alert", text: outcome.message })
        }
      }
      setBusy(true)
      setNotice(null)
      settle(await save(change))
      setBusy(false)
    },
  }
}
