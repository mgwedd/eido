"use client"

import { Button } from "@eido/ui/components/button"
import { cn } from "@eido/ui/lib/utils"
import {
  useNotPaid,
  type BillRow,
  type LooksPaidActions,
  type MarkState,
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
  className?: string
}

/** The bill's own message: a status the owner need not act on, or why the last press did not save. */
function Message({
  mark,
  text,
}: {
  mark: MarkState | undefined
  text: string
}) {
  const failed =
    mark?.status === "failed"
      ? mark.reason
      : mark?.status === "paid"
        ? mark.failed
        : undefined
  return (
    <>
      <p role="status" className="break-words text-muted-foreground">
        {text}
      </p>
      {failed === undefined ? null : (
        <p role="alert" className="text-destructive">
          {markPaidFailureMessage(failed)}
        </p>
      )}
    </>
  )
}

/**
 * Under a bill the bank seems to show as paid: what was paid, "Mark as paid", and a quiet "Not
 * paid". Nothing is closed until the owner presses, and either press can be undone on the spot.
 */
export function LooksPaid({ row, now, actions, className }: LooksPaidProps) {
  const notPaid = useNotPaid()
  const payment = row.looksPaid
  if (payment === undefined) return null
  const mark = actions.markOf(row)
  const saving = mark?.status === "saving"
  const closed = mark?.status === "paid" || (saving && !mark.paid)
  if (mark === undefined && notPaid.includes(notPaidKey(row.id, payment)))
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
      className={cn(
        "min-h-11 md:min-h-8",
        variant === "ghost" && "text-muted-foreground"
      )}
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
        <Message
          mark={mark}
          text={
            closed
              ? "Marked as paid."
              : mark?.status === "not-paid"
                ? "Kept open as not paid."
                : looksPaidText(payment, now)
          }
        />
      </div>
      <div className="flex items-center gap-1">
        {closed ? (
          button("Undo", "ghost", () => actions.undoPaid(row), saving)
        ) : mark?.status === "not-paid" ? (
          button("Undo", "ghost", () => actions.undoNotPaid(row))
        ) : (
          <>
            {button(
              saving ? "Saving…" : "Mark as paid",
              "outline",
              () => actions.markPaid(row),
              saving
            )}
            {button("Not paid", "ghost", () => actions.sayNotPaid(row))}
          </>
        )}
      </div>
    </div>
  )
}
