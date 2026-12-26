"use client"

import { Undo2 } from "lucide-react"
import * as React from "react"

import type { GateNotPutBack } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { NotPutBack } from "@/components/not-put-back"
import { ProblemLine } from "@/components/trace-lines"
import { useSecondPressOver } from "@/hooks/use-second-press"
import {
  nextUndoState,
  requestUndo,
  type UndoEvent,
  type UndoState,
} from "@/lib/undo"

type Projection = "available" | "done" | "none"

/**
 * Undo for one execution, driven by the gate's `undo` projection: nothing for `none`,
 * "Undone" for `done`, and for `available` a button that runs Undoing…, then Undone or
 * an error with Retry. `onSettled` runs after every answer so the caller re-reads the
 * gate; it never retries on its own.
 */
function UndoControl({
  executionId,
  name,
  projection,
  cameUp = false,
  onSettled,
  onSignedOut,
}: {
  executionId: string
  /** What the change was about, so two Undo buttons can be told apart when read aloud. */
  name?: string
  projection: Projection
  /** It comes up by itself, where something else was pressed just now. */
  cameUp?: boolean
  onSettled: () => void
  onSignedOut: () => void
}) {
  const [state, dispatch] = React.useReducer(
    (current: UndoState, event: UndoEvent) => nextUndoState(current, event),
    "idle"
  )
  const [left, setLeft] = React.useState<readonly GateNotPutBack[]>()
  // A second click can land before React re-renders the disabled button.
  const inFlight = React.useRef(false)

  const run = React.useCallback(() => {
    if (inFlight.current) return
    inFlight.current = true
    dispatch("start")
    void requestUndo(executionId).then((outcome) => {
      inFlight.current = false
      if (outcome.status === "unauthenticated") return onSignedOut()
      setLeft(outcome.notPutBack)
      dispatch(outcome.status)
      onSettled()
    })
  }, [executionId, onSettled, onSignedOut])

  const pressable = useSecondPressOver(
    cameUp && projection === "available" ? executionId : null,
    cameUp
  )
  if (projection === "none") return null
  if (projection === "done" || state === "undone")
    return (
      <span className="flex min-w-0 flex-col gap-1 text-sm text-muted-foreground">
        <span role="status">Undone</span>
        {left === undefined ? null : <NotPutBack parts={left} />}
      </span>
    )
  if (state === "going")
    return (
      <span role="status" className="text-sm text-muted-foreground">
        Undoing…
      </span>
    )
  if (state === "failed")
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2">
        <ProblemLine>
          {left === undefined
            ? "Couldn't undo."
            : "Changed again since, so not undone."}
        </ProblemLine>
        {left === undefined ? null : <NotPutBack parts={left} />}
        <Button variant="outline" onClick={run} className="min-h-11">
          Retry
        </Button>
      </span>
    )
  return (
    <Button
      variant="outline"
      onClick={run}
      disabled={state === "undoing" || (cameUp && !pressable)}
      aria-label={
        state === "undoing" || name === undefined ? undefined : `Undo: ${name}`
      }
      className="min-h-11"
    >
      <Undo2 aria-hidden data-icon="inline-start" />
      {state === "undoing" ? <span role="status">Undoing…</span> : "Undo"}
    </Button>
  )
}

export { UndoControl }
