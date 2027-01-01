"use client"

import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import { ProblemLine } from "@/components/trace-lines"
import {
  useNotPaid,
  type BillRow,
  type LooksPaidActions,
} from "@/hooks/use-looks-paid"
import {
  looksPaidText,
  markPaidFailureMessage,
  notPaidKey,
} from "@/lib/looks-paid"

interface LooksPaidProps {
  row: BillRow & { action: string }
  now: Date
  actions: LooksPaidActions
  /** The row has its own Paid and Undo, and says itself what came of them. */
  hintOnly?: boolean
  className?: string
}

/**
 * Under a bill the bank seems to show as paid: what was paid, "Mark as paid", and a quiet "Not
 * paid". Nothing is closed until the owner presses, and either press can be undone on the spot.
 */
export function LooksPaid({
  row,
  now,
  actions,
  hintOnly = false,
  className,
}: LooksPaidProps) {
  const notPaid = useNotPaid()
  const payment = row.looksPaid
  if (payment === undefined) return null
  const { status, saving, failed } = actions.stateOf(row)
  const closed = status !== "open"
  const said = actions.saidNotPaid(row)
  if (hintOnly && closed) return null
  if (!closed && !said && notPaid.includes(notPaidKey(row.id, payment)))
    return null

  const button = (
    label: string,
    variant: "outline" | "ghost",
    onClick: () => void,
    busy = false
  ) => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={saving}
      aria-busy={busy}
      aria-label={`${label}: ${row.action}`}
      onClick={onClick}
      className={cn("min-h-11", variant === "ghost" && "text-muted-foreground")}
    >
      {label}
    </Button>
  )

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal",
        className
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p role="status" className="break-words text-muted-foreground">
          {closed
            ? "Marked as paid."
            : said
              ? "Kept open as not paid."
              : looksPaidText(payment, now)}
        </p>
        {failed === undefined || hintOnly ? null : (
          <ProblemLine className="text-xs">
            {markPaidFailureMessage(failed)}
          </ProblemLine>
        )}
      </div>
      <div className="flex items-center gap-1">
        {closed ? (
          button("Undo", "ghost", () => actions.reopen(row), saving)
        ) : said ? (
          button("Undo", "ghost", () => actions.undoNotPaid(row))
        ) : (
          <>
            {hintOnly
              ? null
              : button(
                  saving ? "Saving…" : "Mark as paid",
                  "outline",
                  () => actions.finish(row),
                  saving
                )}
            {button("Not paid", "ghost", () => actions.sayNotPaid(row))}
          </>
        )}
      </div>
    </div>
  )
}
