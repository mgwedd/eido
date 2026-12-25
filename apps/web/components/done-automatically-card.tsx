"use client"

import Link from "next/link"

import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { DoneAutomaticallySkeleton } from "@/components/skeletons"
import { UndoRun } from "@/components/activity-run"
import { UndoControl } from "@/components/undo-control"
import { useThingsTodos } from "@/hooks/use-things-todos"
import {
  entryName,
  entryTitle,
  formatDayTime,
  type AuditEntry,
  type AuditRun,
} from "@/lib/activity"
import {
  changesText,
  kindsText,
  partyName,
  type ActivityLine,
} from "@/lib/activity-runs"
import { selectDoneAutomatically } from "@/lib/today-done"

export type DoneAutomaticallyState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; entries: AuditEntry[]; runs: AuditRun[] }

const NONE: ActivityLine[] = []

/**
 * The Done automatically card on Today: the latest automatic actions, each named by what it was
 * about, with its undo.
 */
export function DoneAutomaticallyCard({
  state,
  onRetry,
  onUndoSettled,
  onSignedOut,
}: {
  state: DoneAutomaticallyState
  onRetry: () => void
  /** Re-reads the audit log after every undo answer. */
  onUndoSettled: () => void
  onSignedOut: () => void
}) {
  const rows =
    state.status === "ready"
      ? selectDoneAutomatically(state.entries, state.runs)
      : NONE
  const todos = useThingsTodos(rows.map(({ entry }) => entry))
  return (
    <Card role="region" aria-labelledby="today-done-heading">
      <CardHeader>
        <div className="flex items-baseline justify-between gap-3">
          <h2
            id="today-done-heading"
            className="text-xs font-semibold tracking-wider text-muted-foreground uppercase"
          >
            Done automatically
          </h2>
          <Link
            href="/activity"
            className="-my-3 inline-flex min-h-11 items-center text-xs underline"
          >
            Open Activity
          </Link>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {state.status === "loading" ? (
          <>
            <p role="status" className="sr-only">
              Loading automatic actions…
            </p>
            <DoneAutomaticallySkeleton />
          </>
        ) : null}
        {state.status === "error" ? (
          <>
            <p role="alert" className="text-sm">
              Couldn&apos;t load automatic actions.
            </p>
            <Button
              variant="outline"
              onClick={onRetry}
              className="min-h-11 self-start"
            >
              Retry
            </Button>
          </>
        ) : null}
        {state.status === "ready" && rows.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            Nothing done automatically yet.
          </p>
        ) : null}
        {rows.length > 0 ? (
          <ul className="flex flex-col divide-y divide-border">
            {rows.map(({ entry, run }) => {
              if (run !== undefined)
                return (
                  <li
                    key={run.of.id}
                    className="flex flex-col gap-0.5 py-3 first:pt-0 last:pb-0"
                  >
                    <span className="text-sm font-medium">
                      {partyName(run.of.party)} made{" "}
                      {changesText(run.of.changes)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {kindsText(run.of.kinds)} ·{" "}
                      <time dateTime={run.of.to}>
                        {formatDayTime(run.of.to)}
                      </time>
                    </span>
                    <UndoRun
                      run={run.of}
                      entries={run.entries}
                      todos={todos}
                      onSettled={onUndoSettled}
                      onSignedOut={onSignedOut}
                    />
                  </li>
                )
              const name = entryName(entry, todos)
              return (
                <li
                  key={entry.seq}
                  className="flex items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-medium break-words">
                      {name ?? entryTitle(entry)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {name === undefined ? null : `${entryTitle(entry)} · `}
                      <time dateTime={entry.ts}>{formatDayTime(entry.ts)}</time>
                    </span>
                  </div>
                  <UndoControl
                    executionId={entry.target}
                    name={name ?? entryTitle(entry)}
                    projection={entry.undo}
                    onSettled={onUndoSettled}
                    onSignedOut={onSignedOut}
                  />
                </li>
              )
            })}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  )
}
