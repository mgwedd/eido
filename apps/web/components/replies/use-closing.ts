"use client"

import * as React from "react"
import {
  requestObligationChange,
  type ObligationChangeFailure,
} from "@/lib/ledger"

/** One row that Done takes off the owner's hands: everything open on its conversation. */
export interface Closable {
  /** What core sent for it. Marks are kept by it, so once the list is read again core's word counts. */
  source: object
  obligationIds: readonly number[]
  /** How core records it. */
  finish: "done" | "resolve"
}

export interface Closing {
  status: "open" | "saving" | "done"
  /** What Done closed here, and Undo opens again. */
  closed: readonly number[]
  failed?: ObligationChangeFailure
}

export const OPEN: Closing = { status: "open", closed: [] }

/** Closing and reopening rows in place. `onChanged` runs after each that core may have made. */
export function useClosing(onChanged: () => void) {
  const [marks, setMarks] = React.useState<ReadonlyMap<object, Closing>>(
    new Map()
  )
  const busy = React.useRef(new Set<object>())
  const stateOf = ({ source }: Pick<Closable, "source">): Closing =>
    marks.get(source) ?? OPEN

  const move = (
    row: Closable,
    run: (before: Closing) => Promise<Closing>
  ): void => {
    const { source } = row
    if (busy.current.has(source)) return
    busy.current.add(source)
    const before = stateOf(row)
    const set = (state: Closing) =>
      setMarks((current) => new Map(current).set(source, state))
    set({ status: "saving", closed: before.closed })
    void run(before).then((after) => {
      busy.current.delete(source)
      set(after)
      onChanged()
    })
  }

  return {
    stateOf,
    /** Closes each one. One that is closed already is no failure, and Undo leaves it alone. */
    finish: (row: Closable) =>
      move(row, async ({ closed: before }) => {
        const closed = [...before]
        for (const id of row.obligationIds) {
          if (closed.includes(id)) continue
          const result = await requestObligationChange(id, row.finish)
          if (result.status === "changed") closed.push(id)
          else if (result.reason !== "invalid_transition")
            return { status: "open", closed, failed: result.reason }
        }
        return { status: "done", closed }
      }),
    undo: (row: Closable) =>
      move(row, async ({ closed }) => {
        for (const [index, id] of closed.entries()) {
          const result = await requestObligationChange(id, "reopen")
          if (
            result.status !== "changed" &&
            result.reason !== "invalid_transition"
          )
            return {
              status: "done",
              closed: closed.slice(index),
              failed: result.reason,
            }
        }
        return OPEN
      }),
  }
}

export type ClosingRows = ReturnType<typeof useClosing>
