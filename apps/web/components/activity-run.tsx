"use client"

import { Layers } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { StopTodos } from "@/components/stop-todos"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import {
  UndoManyButton,
  UndoManyResult,
  useUndoMany,
} from "@/components/undo-many"
import {
  entryName,
  formatSpan,
  loadRun,
  type AuditEntry,
  type AuditRun,
} from "@/lib/activity"
import {
  cannotUndoText,
  changedTodosUnasked,
  changesText,
  kindsText,
  partyName,
} from "@/lib/activity-runs"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"

const NO_ENTRIES: readonly AuditEntry[] = []

/**
 * Undo for a whole run: one button that names how many changes it takes back, then what became of
 * them, and Stop beside it where it changed to-dos without asking. `onSettled` runs after every
 * answer so the caller reads the log again; what can still be undone always comes from there.
 */
function UndoRun({
  run,
  entries = NO_ENTRIES,
  todos = NO_TODOS,
  onSettled,
  onSignedOut,
}: {
  run: AuditRun
  /** The run's rows, as far as they are loaded. */
  entries?: readonly AuditEntry[]
  /** What Things calls the to-dos the rows name by id. */
  todos?: ThingsTodos
  onSettled: () => void
  onSignedOut: () => void
}) {
  const { busy, came, undo } = useUndoMany({ onSettled, onSignedOut })
  const count = run.undoIds.length
  const fixed = cannotUndoText(run)
  const nameOf = (id: string) => {
    const entry = entries.find(({ target }) => target === id)
    return entry && entryName(entry, todos)
  }
  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-3">
        {count > 0 || busy ? (
          <UndoManyButton
            count={count}
            of={run.changes}
            label={`Undo ${changesText(count)} by ${partyName(run.party)}`}
            busy={busy}
            onUndo={() => void undo(run.undoIds)}
          />
        ) : null}
        <UndoManyResult came={came} nameOf={nameOf} />
        {came === undefined && run.undone > 0 ? (
          <span className="text-xs text-muted-foreground">
            {run.undone === run.changes
              ? "All undone"
              : `${String(run.undone)} undone`}
          </span>
        ) : null}
        {changedTodosUnasked(run, entries) ? (
          <StopTodos party={run.party} />
        ) : null}
      </div>
      {fixed === undefined ? null : (
        <span className="text-xs break-words text-muted-foreground">
          Can’t be undone: {fixed}
        </span>
      )}
    </div>
  )
}

type Rows =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; entries: readonly AuditEntry[] }

/** Every change of an opened run, read again when one of them is undone. */
function RunChanges({
  run,
  children,
  onSignedOut,
}: {
  run: AuditRun
  children: (entries: readonly AuditEntry[]) => React.ReactNode
  onSignedOut: () => void
}) {
  const [rows, setRows] = React.useState<Rows>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const signedOut = React.useEffectEvent(onSignedOut)
  const { id, changes, undone } = run
  const left = run.undoIds.length
  React.useEffect(() => {
    const controller = new AbortController()
    void loadRun(id, controller.signal).then((load) => {
      if (controller.signal.aborted) return
      if (load.status === "unauthenticated") return signedOut()
      // A read that fails behind the rows leaves them on screen.
      setRows((now) =>
        load.status === "ready"
          ? { status: "ready", entries: load.entries }
          : now.status === "ready"
            ? now
            : { status: "error" }
      )
    })
    return () => controller.abort()
  }, [id, changes, undone, left, attempt])
  if (rows.status === "loading") return <RunningLine label="Loading…" />
  if (rows.status === "error")
    return (
      <div className="flex flex-wrap items-center gap-x-3">
        <OutcomeLine role="alert">Could not load these changes.</OutcomeLine>
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => {
            setRows({ status: "loading" })
            setAttempt((n) => n + 1)
          }}
        >
          Retry
        </Button>
      </div>
    )
  return <ul className="flex flex-col">{children(rows.entries)}</ul>
}

/**
 * What one party changed one after another, in one line: who, how many of what, when, and one Undo
 * for all of it. It opens to every one of its changes, each with its own Undo.
 */
function ActivityRun({
  run,
  entries,
  todos,
  children,
  onSettled,
  onSignedOut,
}: {
  run: AuditRun
  /** The run's rows that the page around it has loaded. */
  entries: readonly AuditEntry[]
  todos: ThingsTodos
  /** Its changes, as list items. */
  children: (entries: readonly AuditEntry[]) => React.ReactNode
  onSettled: () => void
  onSignedOut: () => void
}) {
  return (
    <li data-run={run.id} className="flex flex-col border-b px-1 py-1">
      <TraceCollapsible>
        <TraceCollapsibleTrigger className="min-h-11">
          <TraceLine className="items-start">
            <TraceIcon className="mt-0.5">
              <Layers />
            </TraceIcon>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <TraceTitle className="whitespace-normal text-foreground">
                {partyName(run.party)} made {changesText(run.changes)}
              </TraceTitle>
              <span className="min-w-0 break-words">
                {kindsText(run.kinds)}
              </span>
              <span className="font-mono text-xs tabular-nums">
                {formatSpan(run.from, run.to)}
              </span>
            </span>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <RunChanges run={run} onSignedOut={onSignedOut}>
            {children}
          </RunChanges>
        </TraceCollapsibleContent>
      </TraceCollapsible>
      <div className="pl-6">
        <UndoRun
          run={run}
          entries={entries}
          todos={todos}
          onSettled={onSettled}
          onSignedOut={onSignedOut}
        />
      </div>
    </li>
  )
}

export { ActivityRun, UndoRun }
