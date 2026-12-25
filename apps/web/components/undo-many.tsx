"use client"

import { Undo2 } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { NotPutBack } from "@/components/not-put-back"
import { ProblemLine } from "@/components/trace-lines"
import { requestUndoRun, undoRunText, type RunUndoOutcome } from "@/lib/undo"

/** How long to wait before asking about changes still being undone, and how often to ask. */
const ASK_AGAIN_MS = 1_500
const ASK_AGAIN_MOST = 40

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Undone = Extract<RunUndoOutcome, { status: "answered" }>["items"][number]

/** One press that takes back several changes, and what became of each. */
export function useUndoMany({
  onSettled,
  onSignedOut,
}: {
  onSettled: () => void
  onSignedOut: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [came, setCame] = React.useState<
    ReadonlyMap<string, Undone> | "unconfirmed"
  >()
  // A second click can land before React re-renders the disabled button.
  const inFlight = React.useRef(false)
  const gone = React.useRef(false)
  React.useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
    }
  }, [])

  const undo = async (ids: readonly string[]) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const known = new Map<string, Undone>()
    let ask = ids
    for (let round = 0; ask.length > 0 && round < ASK_AGAIN_MOST; round++) {
      if (round > 0) await wait(ASK_AGAIN_MS)
      if (gone.current) return
      const outcome = await requestUndoRun(ask)
      if (outcome.status === "unauthenticated") return onSignedOut()
      if (outcome.status === "unconfirmed") {
        setCame("unconfirmed")
        break
      }
      for (const item of outcome.items) known.set(item.id, item)
      setCame(new Map(known))
      ask = ask.filter((id) => known.get(id)?.outcome === "running")
    }
    inFlight.current = false
    setBusy(false)
    onSettled()
  }
  return { busy, came, undo }
}

/** What a press of Undo came to, and what it left as it is. */
export function UndoManyResult({
  came,
  nameOf,
}: {
  came: ReturnType<typeof useUndoMany>["came"]
  nameOf?: (id: string) => string | undefined
}) {
  if (came === undefined) return null
  const items = came === "unconfirmed" ? [] : [...came.values()]
  const said =
    came === "unconfirmed"
      ? { text: "No answer. Some may be undone.", attention: true }
      : undoRunText(items.map(({ outcome }) => outcome))
  return (
    <>
      {said.attention ? (
        <ProblemLine>{said.text}</ProblemLine>
      ) : (
        <span role="status" className="text-sm text-muted-foreground">
          {said.text}
        </span>
      )}
      {items.map(({ id, notPutBack }) =>
        notPutBack === undefined ? null : (
          <NotPutBack key={id} name={nameOf?.(id)} parts={notPutBack} />
        )
      )}
    </>
  )
}

/** The button: how many it takes back, of how many. One alone needs no count. */
export function UndoManyButton({
  count,
  of,
  label,
  busy,
  disabled = false,
  onUndo,
}: {
  count: number
  of: number
  /** What it takes back, for a screen reader. */
  label: string
  busy: boolean
  disabled?: boolean
  onUndo: () => void
}) {
  return (
    <Button
      variant="ghost"
      disabled={busy || disabled}
      onClick={onUndo}
      aria-label={busy ? undefined : label}
      className="-ml-2 min-h-11"
    >
      <Undo2 aria-hidden data-icon="inline-start" />
      {busy ? (
        <span role="status">Undoing…</span>
      ) : of === 1 ? (
        "Undo"
      ) : count === of ? (
        `Undo all ${String(count)}`
      ) : (
        `Undo ${String(count)}`
      )}
    </Button>
  )
}
