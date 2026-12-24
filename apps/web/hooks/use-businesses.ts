"use client"

import * as React from "react"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import { loadEntities, type FilterEntity } from "@/lib/today-due-soon"

const NONE: readonly FilterEntity[] = []

/** What a list can be filtered by: the owner's personal side, properties and companies. */
export function useBusinesses(): readonly FilterEntity[] {
  const [entities, setEntities] = React.useState(NONE)
  const [failed, setFailed] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadEntities(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setFailed(result.status !== "ok")
      if (result.status === "ok") setEntities(result.entities)
    })
    return () => controller.abort()
  }, [attempt])
  useRetryOnReturn(failed, () => setAttempt((n) => n + 1))
  return entities
}
