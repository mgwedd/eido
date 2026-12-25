"use client"

import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { RowActions } from "@/components/list-parts"
import { Dot, type Mark } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import type { LooksPaidActions } from "@/hooks/use-looks-paid"
import type { ObligationItem } from "@/lib/ledger"
import { markPaidFailureMessage } from "@/lib/looks-paid"
import { daysTo } from "@/lib/bill-line"
import { formatDueText, obligationStatusChip } from "@/lib/today-due-soon"
import { formatMoney } from "@/lib/transactions"

/** Something to pay, not only a date to keep or an answer to give. */
const isPayment = (row: ObligationItem): boolean =>
  row.amount !== undefined || row.looksPaid !== undefined

export function amountOf(row: ObligationItem): string | null {
  return row.amount === undefined
    ? null
    : formatMoney(row.amount.amountCents, row.amount.currency)
}

/** The row's mark: paid, still to pay, overdue, or nothing of the owner's to do. */
export function BillMark({
  row,
  actions,
  now,
}: {
  row: ObligationItem
  actions: LooksPaidActions
  now: Date
}) {
  const { status } = actions.stateOf(row)
  const mark: Mark =
    status === "done"
      ? "so"
      : status === "dismissed" || row.direction === "waiting"
        ? "past"
        : row.dueAt !== null && daysTo(row.dueAt, now) < 0
          ? "stopped"
          : "waits"
  return (
    <span className="flex w-3.5 shrink-0 justify-center">
      <Dot mark={mark} />
    </span>
  )
}

/** Where the row stands, in words: when it is due while it is open, else how it ended. */
export function BillStatus({
  row,
  actions,
  now,
  form = "long",
}: {
  row: ObligationItem
  actions: LooksPaidActions
  now: Date
  /** Short in a card: the day alone, without how far off it is. */
  form?: "long" | "short"
}) {
  const { status, changed } = actions.stateOf(row)
  const chip = obligationStatusChip({
    status,
    direction: row.direction,
    hasPendingDraft: row.hasDraftIntent,
  })
  if (status !== "open")
    return (
      <span role={changed ? "status" : undefined}>
        {status === "done" && isPayment(row) ? "Paid" : chip.label}
      </span>
    )
  const due =
    row.dueAt === null
      ? { text: "No due date", isOverdue: false }
      : formatDueText(row.dueAt, now, form)
  return (
    <span role={changed ? "status" : undefined}>
      <span
        className={cn(
          due.isOverdue && row.direction !== "waiting" && "text-destructive"
        )}
      >
        {due.text}
      </span>
      {chip.variant === "open" ? null : ` · ${chip.label}`}
    </span>
  )
}

/** Paid (or Done, where there is nothing to pay) and its Undo. A dismissed row has neither. */
export function BillButton({
  row,
  actions,
}: {
  row: ObligationItem
  actions: LooksPaidActions
}) {
  const { status, saving } = actions.stateOf(row)
  if (status === "dismissed") return null
  const open = status === "open"
  const label = !open ? "Undo" : isPayment(row) ? "Paid" : "Done"
  return (
    <Button
      variant={open ? "outline" : "ghost"}
      className="min-h-11 min-w-16"
      disabled={saving}
      aria-busy={saving}
      aria-label={`${label}: ${row.action}`}
      onClick={() => (open ? actions.finish(row) : actions.reopen(row))}
    >
      {label}
    </Button>
  )
}

/** Why the last press on this row did not save. */
export function BillFailure({
  row,
  actions,
}: {
  row: ObligationItem
  actions: LooksPaidActions
}) {
  const { failed } = actions.stateOf(row)
  return failed === undefined ? null : (
    <ProblemLine className="pb-2 pl-6.5">
      {markPaidFailureMessage(failed)}
    </ProblemLine>
  )
}

/** The right of a bill's row: what it costs, and the button. */
export function BillActions(props: {
  row: ObligationItem
  actions: LooksPaidActions
}) {
  const amount = amountOf(props.row)
  return (
    <RowActions>
      {amount === null ? null : (
        <span className="font-medium tabular-nums">{amount}</span>
      )}
      <BillButton {...props} />
    </RowActions>
  )
}
