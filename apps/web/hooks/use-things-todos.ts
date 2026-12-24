"use client"

import * as React from "react"
import { NO_TODOS, loadTodos, type ThingsTodos } from "@/lib/queue/todos"
import type { PendingIntent } from "@/lib/today"

/** The Things name and status of every to-do the waiting proposals are about. */
export function useThingsTodos(intents: readonly PendingIntent[]): ThingsTodos {
  const [todos, setTodos] = React.useState(NO_TODOS)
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
      if (!controller.signal.aborted) setTodos(next)
    })
    return () => controller.abort()
  }, [wanted])
  return todos
}
