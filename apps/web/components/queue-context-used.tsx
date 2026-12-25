"use client"

import * as React from "react"

import { loadSourceNames } from "@/lib/queue/api"

/**
 * The names of the documents a proposal was built from. While they load, and when core cannot
 * answer or knows only some of them, it says how many are not named.
 */
export function QueueContextUsed({
  documentIds,
}: {
  documentIds: readonly string[]
}) {
  const [names, setNames] = React.useState<readonly string[]>([])
  const key = documentIds.join(",")

  React.useEffect(() => {
    if (key === "") return
    const controller = new AbortController()
    void loadSourceNames(key.split(","), controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setNames(result.ok ? result.value : [])
    })
    return () => controller.abort()
  }, [key])

  if (documentIds.length === 0) return null
  const unnamed = documentIds.length - names.length
  const more = names.length === 0 ? "" : "more "
  return (
    <ul className="flex flex-col gap-1">
      {names.map((name, index) => (
        <li key={`${name}-${String(index)}`} className="break-words">
          {name}
        </li>
      ))}
      {unnamed > 0 ? (
        <li>
          {unnamed === 1
            ? `1 ${more}source`
            : `${String(unnamed)} ${more}sources`}
        </li>
      ) : null}
    </ul>
  )
}
