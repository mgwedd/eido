"use client"

import * as React from "react"
import { goToUnlock } from "@/components/approval-parts"
import type { Result } from "@/lib/inbox/api"

type Pages<T> = {
  loaded: T[]
  /** What `LoadMore` shows. */
  status: "idle" | "loading" | "error"
}

/**
 * Pages of a list inside a card, read only when asked for and from the place asked for: a list that
 * loads by itself is `hooks/use-pages.ts`.
 */
export function useListPages<T extends { next: number | null }>(
  load: (offset: number, signal: AbortSignal) => Promise<Result<T>>
) {
  const [pages, setPages] = React.useState<Pages<T>>({
    loaded: [],
    status: "idle",
  })
  const reading = React.useRef<AbortController>(null)
  React.useEffect(() => () => reading.current?.abort(), [])

  const more = async (offset = 0) => {
    reading.current?.abort()
    const controller = new AbortController()
    reading.current = controller
    setPages((current) => ({ ...current, status: "loading" }))
    const result = await load(offset, controller.signal)
    if (controller.signal.aborted) return
    if (!result.ok && result.reason === "signed_out") return goToUnlock()
    setPages((current) =>
      result.ok
        ? { loaded: [...current.loaded, result.value], status: "idle" }
        : { ...current, status: "error" }
    )
  }
  return { ...pages, next: pages.loaded.at(-1)?.next ?? null, more }
}
