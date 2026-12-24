"use client"

import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { goToUnlock } from "@/components/inbox/use-inbox"
import { OutcomeLine } from "@/components/trace-lines"
import type { Result } from "@/lib/inbox/api"

type Pages<T> = {
  loaded: T[]
  status: "idle" | "loading" | "failed"
}

/** Pages of a list, read one at a time when asked for. */
export function usePages<T extends { next: number | null }>(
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
        : { ...current, status: "failed" }
    )
  }
  return { ...pages, next: pages.loaded.at(-1)?.next ?? null, more }
}

export function MoreButton({
  status,
  onClick,
  children,
}: {
  status: Pages<unknown>["status"]
  onClick: () => void
  children: string
}) {
  return (
    <>
      {status === "failed" ? (
        <OutcomeLine role="alert">Could not load more.</OutcomeLine>
      ) : null}
      <Button
        variant="ghost"
        className="min-h-11 self-start px-2"
        disabled={status === "loading"}
        onClick={onClick}
      >
        {status === "loading"
          ? "Loading…"
          : status === "failed"
            ? "Retry"
            : children}
      </Button>
    </>
  )
}
