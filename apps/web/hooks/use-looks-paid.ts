"use client"

import * as React from "react"
import {
  useObligationMarks,
  type MarkedRow,
  type ObligationMarks,
} from "@/hooks/use-obligation-marks"
import {
  notPaidKey,
  readNotPaid,
  setNotPaid,
  subscribeNotPaid,
  type LooksPaid,
} from "@/lib/looks-paid"

/** A row of a list, as core sent it. */
export interface BillRow extends MarkedRow {
  looksPaid?: LooksPaid
}

const NONE: readonly string[] = []

/** The "not paid" answers kept on this device. */
export function useNotPaid(): readonly string[] {
  return React.useSyncExternalStore(subscribeNotPaid, readNotPaid, () => NONE)
}

export interface LooksPaidActions extends ObligationMarks {
  /** Said here, so the row can take it back until the list is read again. */
  saidNotPaid: (row: BillRow) => boolean
  sayNotPaid: (row: BillRow) => void
  undoNotPaid: (row: BillRow) => void
}

/** Marking bills as paid from a list. `onChanged` runs after core closed or reopened one. */
export function useLooksPaid(onChanged?: () => void): LooksPaidActions {
  const marks = useObligationMarks("done", onChanged)
  const [said, setSaid] = React.useState<ReadonlySet<BillRow>>(new Set())

  const say = (row: BillRow, notPaid: boolean) => {
    if (row.looksPaid === undefined) return
    setNotPaid(notPaidKey(row.id, row.looksPaid), notPaid)
    setSaid((current) => {
      const next = new Set(current)
      if (notPaid) next.add(row)
      else next.delete(row)
      return next
    })
  }

  return {
    ...marks,
    saidNotPaid: (row) => said.has(row),
    sayNotPaid: (row) => say(row, true),
    undoNotPaid: (row) => say(row, false),
  }
}
