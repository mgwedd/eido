"use client"

import * as React from "react"
import {
  requestObligationChange,
  type ObligationChange,
  type ObligationChangeFailure,
  type ObligationStatus,
} from "@/lib/ledger"

/** A row of a list, as core sent it. */
export interface MarkedRow {
  id: number
  /** Absent in the lists that hold open rows only. */
  status?: ObligationStatus
}

/** What the owner did about one row since the list was read. */
type Mark =
  | { status: "saving"; from: ObligationStatus }
  | {
      status: ObligationStatus
      /** Why the last press did not save; the row is as it was. */
      failed?: ObligationChangeFailure
    }

export interface RowState {
  status: ObligationStatus
  saving: boolean
  failed?: ObligationChangeFailure
  /** The owner changed it here, so it can be said aloud. */
  changed: boolean
}

export interface ObligationMarks {
  stateOf: (row: MarkedRow) => RowState
  finish: (row: MarkedRow) => void
  reopen: (row: MarkedRow) => void
}

/**
 * Closing and reopening rows of a list, in place. `finishing` is the change core records, and
 * `onChanged` runs after each one it made.
 */
export function useObligationMarks(
  finishing: Exclude<ObligationChange, "reopen">,
  onChanged?: () => void
): ObligationMarks {
  // Kept by the row object: once the list is read again core's word counts.
  const [marks, setMarks] = React.useState<ReadonlyMap<MarkedRow, Mark>>(
    new Map()
  )
  const pending = React.useRef(new Set<MarkedRow>())

  const change = (row: MarkedRow, to: "open" | "done") => {
    if (pending.current.has(row)) return
    pending.current.add(row)
    const set = (mark: Mark) =>
      setMarks((current) => new Map(current).set(row, mark))
    const from = stateOf(row).status
    set({ status: "saving", from })
    void requestObligationChange(
      row.id,
      to === "done" ? finishing : "reopen"
    ).then((outcome) => {
      pending.current.delete(row)
      set(
        outcome.status === "changed"
          ? { status: to }
          : { status: from, failed: outcome.reason }
      )
      if (outcome.status === "changed") onChanged?.()
    })
  }

  const stateOf = (row: MarkedRow): RowState => {
    const mark = marks.get(row)
    if (mark === undefined)
      return { status: row.status ?? "open", saving: false, changed: false }
    if (mark.status === "saving")
      return { status: mark.from, saving: true, changed: false }
    return {
      status: mark.status,
      saving: false,
      changed: mark.failed === undefined,
      ...(mark.failed === undefined ? {} : { failed: mark.failed }),
    }
  }

  return {
    stateOf,
    finish: (row) => change(row, "done"),
    reopen: (row) => change(row, "open"),
  }
}
