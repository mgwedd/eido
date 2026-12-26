"use client"

import * as React from "react"

import { accessOffers, LATEST_EDITION } from "@eido/schemas"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { loadAccess } from "@/lib/access/api"
import { offeredTo } from "@/lib/access/changes"
import { partiesOf } from "@/lib/access/draft"
import { stoppedWords } from "@/lib/access/extra"

/** Which new defaults the owner put off on this device, by their number. Newer ones show again. */
export const PUT_OFF_KEY = "eido.access.put-off"

const NOWHERE = () => () => undefined
const putOff = (): string | null => {
  try {
    return window.localStorage.getItem(PUT_OFF_KEY)
  } catch {
    return null
  }
}

/** Whether the owner said not now to these defaults on this device. */
export const defaultsPutOff = (): boolean => putOff() === String(LATEST_EDITION)

export function putDefaultsOff(): void {
  try {
    window.localStorage.setItem(PUT_OFF_KEY, String(LATEST_EDITION))
  } catch {
    // Private browsing: it is put away until the page is opened again.
  }
}

/**
 * Whether new defaults wait for the owner's answer, and what an update stopped until then. Null
 * while it is not known and when there is nothing to answer. Nothing is said when it can't be read:
 * the page itself says that.
 */
export function useAccessReview(): {
  /** What the update stopped, in words. */
  stopped: string | undefined
  /** Who the new defaults are for. */
  names: string
  /** The owner said not now, on this device. */
  dismissed: boolean
  dismiss: () => void
} | null {
  const [due, setDue] = React.useState<{
    stopped: string | undefined
    names: string
  }>()
  const [attempt, setAttempt] = React.useState(0)
  const [now, setNow] = React.useState(false)
  const stored = React.useSyncExternalStore(NOWHERE, putOff, () => null)
  React.useEffect(() => {
    const controller = new AbortController()
    loadAccess(controller.signal).then(
      (load) => {
        if (controller.signal.aborted || load.status !== "ready") return
        const { view } = load
        const offers =
          view.review && view.verified && view.nobody !== true
            ? accessOffers(
                view.rules,
                view.chosen,
                partiesOf(view.rules).map((party) => party.id)
              )
            : []
        setDue(
          offers.length > 0
            ? {
                stopped: stoppedWords(view),
                names: offeredTo(view.rules, offers),
              }
            : undefined
        )
      },
      () => {
        // Aborted on unmount; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])
  const readAgain = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(readAgain)
  // Answered in the access card, or put away on another copy of the day.
  const changed = useSettingsChanged(readAgain)
  if (due === undefined) return null
  return {
    ...due,
    dismissed: now || stored === String(LATEST_EDITION),
    dismiss: () => {
      setNow(true)
      putDefaultsOff()
      changed()
    },
  }
}
