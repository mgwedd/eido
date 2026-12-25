"use client"

import Link from "next/link"

import { DaySection, DaySkeleton, ReadProblem } from "@/components/day-section"
import { DeedLines } from "@/components/deed-row"
import { ThingRows } from "@/components/things/marks"
import { useRead } from "@/hooks/use-read"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { useWorkChanged } from "@/hooks/use-work-changed"
import type { AuditEntry, AuditRun } from "@/lib/activity"
import type { ActivityLine } from "@/lib/activity-runs"
import { thingHref } from "@/lib/things"
import {
  loadDoneAutomatically,
  selectDoneAutomatically,
} from "@/lib/today-done"

export type DoneAutomaticallyState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "offline" }
  | { status: "ready"; entries: AuditEntry[]; runs: AuditRun[] }

const NONE: ActivityLine[] = []

/** The latest changes eido made on its own, each named by what it was about, with its Undo. */
export function DoneAutomaticallySection({
  state,
  onRetry,
  onUndoSettled,
}: {
  state: DoneAutomaticallyState
  onRetry: () => void
  /** Reads the record again after every undo answer. */
  onUndoSettled: () => void
}) {
  const rows =
    state.status === "ready"
      ? selectDoneAutomatically(state.entries, state.runs)
      : NONE
  const todos = useThingsTodos(rows.map(({ entry }) => entry))
  return (
    <DaySection
      title="Done on its own"
      aside={
        <Link
          href={thingHref("done")}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
        >
          What eido did
        </Link>
      }
    >
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading what eido did on its own…
          </p>
          <DaySkeleton rows={2} />
        </>
      ) : null}
      {state.status === "error" || state.status === "offline" ? (
        <ReadProblem
          text="Couldn't load what eido did on its own."
          onRetry={onRetry}
        />
      ) : null}
      {state.status === "ready" && rows.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Nothing yet.
        </p>
      ) : null}
      {rows.length > 0 ? (
        <ThingRows>
          <DeedLines lines={rows} todos={todos} onUndoSettled={onUndoSettled} />
        </ThingRows>
      ) : null}
    </DaySection>
  )
}

/** The same, reading for itself. */
export function DoneAutomatically() {
  const { state, retry, refresh } = useRead(loadDoneAutomatically)
  const changed = useWorkChanged(refresh)
  return (
    <DoneAutomaticallySection
      state={state}
      onRetry={retry}
      onUndoSettled={() => {
        refresh()
        changed()
      }}
    />
  )
}
