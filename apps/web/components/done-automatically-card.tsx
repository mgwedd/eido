"use client"

import Link from "next/link"

import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { DoneAutomaticallySkeleton } from "@/components/skeletons"
import { UndoControl } from "@/components/undo-control"
import { useThingsTodos } from "@/hooks/use-things-todos"
import {
  entryName,
  entryTitle,
  formatDayTime,
  type AuditEntry,
} from "@/lib/activity"
import { selectDoneAutomatically } from "@/lib/today-done"

export type DoneAutomaticallyState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; entries: AuditEntry[] }

const NONE: AuditEntry[] = []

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
    state.status === "ready" ? selectDoneAutomatically(state.entries) : NONE
  const todos = useThingsTodos(rows)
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
          <Link href="/activity" className="text-xs underline">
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
            <Button variant="outline" onClick={onRetry} className="self-start">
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
            {rows.map((entry) => {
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
