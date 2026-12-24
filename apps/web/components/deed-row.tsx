"use client"

import * as React from "react"

import { Dot, ThingRow } from "@/components/things/marks"
import { UndoControl } from "@/components/undo-control"
import { signedOut } from "@/hooks/use-read"
import {
  entryName,
  entryTitle,
  formatDayTime,
  type AuditEntry,
} from "@/lib/activity"
import type { ThingsTodos } from "@/lib/queue/todos"

/** One thing that was done: what it was about, when, and its Undo in place. */
export function DeedRow({
  entry,
  todos,
  onUndoSettled,
}: {
  entry: AuditEntry
  /** What Things calls the to-dos the rows name by id. */
  todos: ThingsTodos
  onUndoSettled: () => void
}) {
  const name = entryName(entry, todos)
  return (
    <li>
      <ThingRow
        mark={<Dot mark={entry.undo === "done" ? "past" : "so"} />}
        title={name ?? entryTitle(entry)}
        detail={
          <>
            {name === undefined ? null : `${entryTitle(entry)}, `}
            <time dateTime={entry.ts}>{formatDayTime(entry.ts)}</time>
          </>
        }
      >
        <UndoControl
          executionId={entry.target}
          name={name ?? entryTitle(entry)}
          projection={entry.undo}
          onSettled={onUndoSettled}
          onSignedOut={signedOut}
        />
      </ThingRow>
    </li>
  )
}
