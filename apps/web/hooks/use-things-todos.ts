"use client"

import * as React from "react"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { NO_TODOS, loadTodos, type ThingsTodos } from "@/lib/queue/todos"
import type { PendingIntent } from "@/lib/today"

/**
 * The Things name and status of every to-do the waiting proposals are about, read again when the
 * owner comes back: they may have been in Things. Not while `held`, and a failed read keeps the
 * names already known.
 */
export function useThingsTodos(
  intents: readonly PendingIntent[],
  held = false
): ThingsTodos {
  const [todos, setTodos] = React.useState(NO_TODOS)
  const [attempt, setAttempt] = React.useState(0)
  // Joined, so the names are read again only when the to-dos asked about change.
  const wanted = [
    ...new Set(
      intents.flatMap(({ thingsTodoId }) =>
        thingsTodoId === undefined ? [] : [thingsTodoId]
      )
    ),
  ].join("\n")
  React.useEffect(() => {
    if (wanted === "") return
    const controller = new AbortController()
    void loadTodos(wanted.split("\n"), controller.signal).then((next) => {
      if (!controller.signal.aborted && next !== null) setTodos(next)
    })
    return () => controller.abort()
  }, [wanted, attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1), { paused: held })
  return todos
}
