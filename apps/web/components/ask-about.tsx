"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { Button } from "@eido/ui/components/button"
import { ProblemLine } from "@/components/trace-lines"
import { threadHref } from "@/lib/things"

/** Starts a chat about what the card shows and goes to it. `start` gives its id, or null when it failed. */
export function AskAbout({
  start,
}: {
  start: (signal: AbortSignal) => Promise<string | null>
}) {
  const router = useRouter()
  const [state, setState] = React.useState<"idle" | "busy" | "failed">("idle")
  const running = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => running.current?.abort(), [])

  const ask = async () => {
    const controller = new AbortController()
    running.current = controller
    setState("busy")
    const id = await start(controller.signal)
    if (controller.signal.aborted) return
    setState(id === null ? "failed" : "idle")
    if (id !== null) router.push(threadHref(id))
  }

  return (
    <>
      <Button
        className="min-h-11"
        disabled={state === "busy"}
        aria-busy={state === "busy"}
        onClick={() => void ask()}
      >
        Ask about this
      </Button>
      {state === "failed" ? (
        <ProblemLine className="basis-full">
          Couldn&apos;t start a chat about this. Try again.
        </ProblemLine>
      ) : null}
    </>
  )
}
