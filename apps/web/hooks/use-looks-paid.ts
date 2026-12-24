"use client"

import * as React from "react"
import { requestObligationChange } from "@/lib/ledger"
import type { ObligationChangeFailure } from "@/lib/ledger"
import {
  notPaidKey,
  readNotPaid,
  setNotPaid,
  subscribeNotPaid,
  type LooksPaid,
} from "@/lib/looks-paid"

/** What the owner did about one bill on this page. A bill with none shows the suggestion. */
export type MarkState =
  | { status: "saving"; paid: boolean }
  | { status: "paid"; failed?: ObligationChangeFailure }
  /** Said not to be paid; the row says so until the page is left, so a slip can be taken back. */
  | { status: "not-paid" }
  | { status: "failed"; reason: ObligationChangeFailure }

/** A row of a list, as core sent it. */
export interface BillRow {
  id: number
  looksPaid?: LooksPaid
}

const NONE: readonly string[] = []

/** The "not paid" answers kept on this device. */
export function useNotPaid(): readonly string[] {
  return React.useSyncExternalStore(subscribeNotPaid, readNotPaid, () => NONE)
}

export interface LooksPaidActions {
  markOf: (row: BillRow) => MarkState | undefined
  markPaid: (row: BillRow) => void
  undoPaid: (row: BillRow) => void
  sayNotPaid: (row: BillRow) => void
  undoNotPaid: (row: BillRow) => void
}

/** Marking bills as paid from a list. `onChanged` runs after core closed or reopened one. */
export function useLooksPaid(onChanged?: () => void): LooksPaidActions {
  // Each mark is kept by the payment object of the read it was made on. Once the list is read
  // again core's word counts, so a bill reopened somewhere else does not go on saying it is paid.
  const [marks, setMarks] = React.useState<ReadonlyMap<LooksPaid, MarkState>>(
    new Map()
  )
  const set = (row: BillRow, state: MarkState | null) => {
    const payment = row.looksPaid
    if (payment === undefined) return
    setMarks((current) => {
      const next = new Map(current)
      if (state === null) next.delete(payment)
      else next.set(payment, state)
      return next
    })
  }

  return {
    markOf: (row) =>
      row.looksPaid === undefined ? undefined : marks.get(row.looksPaid),
    markPaid: (row) => {
      set(row, { status: "saving", paid: true })
      void requestObligationChange(row.id, "done").then((outcome) => {
        if (outcome.status === "failed") {
          set(row, { status: "failed", reason: outcome.reason })
          return
        }
        set(row, { status: "paid" })
        onChanged?.()
      })
    },
    undoPaid: (row) => {
      set(row, { status: "saving", paid: false })
      void requestObligationChange(row.id, "reopen").then((outcome) => {
        if (outcome.status === "failed") {
          set(row, { status: "paid", failed: outcome.reason })
          return
        }
        set(row, null)
        onChanged?.()
      })
    },
    sayNotPaid: (row) => {
      if (row.looksPaid === undefined) return
      setNotPaid(notPaidKey(row.id, row.looksPaid), true)
      set(row, { status: "not-paid" })
    },
    undoNotPaid: (row) => {
      if (row.looksPaid === undefined) return
      setNotPaid(notPaidKey(row.id, row.looksPaid), false)
      set(row, null)
    },
  }
}
