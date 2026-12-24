"use client"

import { Undo2 } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
} from "@eido/ui/components/trace"
import { Dot, ThingRow } from "@/components/things/marks"
import { signedOut } from "@/hooks/use-read"
import { formatSpan, type AuditRun } from "@/lib/activity"
import { changesText, kindsText, partyName } from "@/lib/activity-runs"
import { requestUndoRun, undoRunText, type ChangeUndo } from "@/lib/undo"

/** How long to wait before asking about changes still being undone, and how often to ask. */
const ASK_AGAIN_MS = 1_500
const ASK_AGAIN_MOST = 40

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Undo for a whole run: one button that names how many changes it takes back, then what became of
 * them. `onSettled` runs after every answer so the caller reads the log again; what can still be
 * undone always comes from there.
 */
function UndoRun({
  run,
  onSettled,
  onSignedOut,
}: {
  run: AuditRun
  onSettled: () => void
  onSignedOut: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [came, setCame] = React.useState<
    ReadonlyMap<string, ChangeUndo> | "unconfirmed"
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

  const undo = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const known = new Map<string, ChangeUndo>()
    let ask: readonly string[] = run.undoIds
    for (let round = 0; ask.length > 0 && round < ASK_AGAIN_MOST; round++) {
      if (round > 0) await wait(ASK_AGAIN_MS)
      if (gone.current) return
      const outcome = await requestUndoRun(ask)
      if (outcome.status === "unauthenticated") return onSignedOut()
      if (outcome.status === "unconfirmed") {
        setCame("unconfirmed")
        break
      }
      for (const { id, outcome: how } of outcome.items) known.set(id, how)
      setCame(new Map(known))
      ask = ask.filter((id) => known.get(id) === "running")
    }
    inFlight.current = false
    setBusy(false)
    onSettled()
  }

  const said =
    came === undefined
      ? undefined
      : came === "unconfirmed"
        ? {
            text: "No answer. Some may be undone.",
            attention: true,
          }
        : undoRunText([...came.values()])
  const count = run.undoIds.length
  return (
    <div className="flex flex-wrap items-center gap-x-3">
      {count > 0 || busy ? (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => void undo()}
          aria-label={
            busy
              ? undefined
              : `Undo ${changesText(count)} by ${partyName(run.party)}`
          }
          className="-ml-2 min-h-11"
        >
          <Undo2 aria-hidden data-icon="inline-start" />
          {busy ? (
            <span role="status">Undoing…</span>
          ) : count === run.changes ? (
            `Undo all ${String(count)}`
          ) : (
            `Undo ${String(count)}`
          )}
        </Button>
      ) : null}
      {said === undefined ? null : (
        <span
          role={said.attention ? "alert" : "status"}
          className={
            said.attention
              ? "text-sm text-destructive"
              : "text-sm text-muted-foreground"
          }
        >
          {said.text}
        </span>
      )}
      {said === undefined && run.undone > 0 ? (
        <span className="text-sm text-muted-foreground">
          {run.undone === run.changes
            ? "All undone"
            : `${String(run.undone)} undone`}
        </span>
      ) : null}
      {run.cannotUndo.length > 0 ? (
        <span className="text-sm break-words text-muted-foreground">
          Cannot be undone: {kindsText(run.cannotUndo)}
        </span>
      ) : null}
    </div>
  )
}

/**
 * What one party changed one after another, in one line: who, how many of what, when, and one Undo
 * for all of it. With its rows it opens to them, each with its own Undo.
 */
function ActivityRun({
  run,
  children,
  onSettled,
}: {
  run: AuditRun
  /** The run's rows, as list items. */
  children?: React.ReactNode
  onSettled: () => void
}) {
  const line = (
    <ThingRow
      mark={<Dot mark={run.undone === run.changes ? "past" : "so"} />}
      title={`${partyName(run.party)} made ${changesText(run.changes)}`}
      detail={`${kindsText(run.kinds)}, ${formatSpan(run.from, run.to)}`}
    />
  )
  return (
    <li data-run={run.id} className="flex flex-col">
      {children === undefined ? (
        line
      ) : (
        <TraceCollapsible>
          <TraceCollapsibleTrigger className="w-full text-foreground underline-offset-4 hover:underline">
            {line}
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <ul className="flex flex-col divide-y">{children}</ul>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      )}
      <div className="pl-6">
        <UndoRun run={run} onSettled={onSettled} onSignedOut={signedOut} />
      </div>
    </li>
  )
}

export { ActivityRun, UndoRun }
