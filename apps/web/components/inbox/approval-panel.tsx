"use client"

import * as React from "react"
import { KeyRound } from "lucide-react"
import type { GateMailSortStatus } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  ApprovalLines,
  SendersMissing,
} from "@/components/inbox/approval-lines"
import { WaitDot } from "@/components/inbox/marks"
import { RunningLine } from "@/components/trace-lines"
import type { SortApproval } from "@/lib/inbox/approval"
import { clearWords, count } from "@/lib/inbox/words"

/**
 * What the passkey signs, account by account, read from the approvals themselves, and who the mail
 * is from, read by the gate from the lists they sign. It stands on screen while the prompt is up,
 * and waits here when the prompt was closed.
 */
export function ApprovalPanel({
  approvals,
  lists,
  signing,
  accountName,
  notice,
  onApprove,
  onChange,
}: {
  approvals: readonly SortApproval[]
  /** One for each approval, in their order. Without them there is nothing to approve yet. */
  lists: readonly GateMailSortStatus[] | undefined
  signing: boolean
  accountName: (connector: string) => string
  notice: React.ReactNode
  onApprove: () => void
  onChange: () => void
}) {
  const id = React.useId()
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-xl border-2 border-dashed border-approval-foreground p-4"
    >
      <h3
        id={id}
        data-focus
        tabIndex={-1}
        className="flex items-center gap-2.5 text-base font-semibold outline-none"
      >
        <WaitDot />
        {clearWords(approvals.flatMap(({ groups }) => groups))}
      </h3>
      {approvals.map((approval, index) => (
        <div key={approval.intentId} className="flex flex-col">
          <p className="flex justify-between gap-3 text-sm text-muted-foreground">
            <span className="min-w-0 break-words">
              {accountName(approval.connector)}
            </span>
            {approvals.length > 1 ? (
              <span className="shrink-0 tabular-nums">
                {count(approval.count)}
              </span>
            ) : null}
          </p>
          <ApprovalLines approval={approval} list={lists?.[index]} />
        </div>
      ))}
      <p className="text-sm text-muted-foreground">
        Undo works for 30 days. Nothing is deleted.
      </p>
      {notice}
      {lists === undefined ? (
        <SendersMissing loading={signing} onRetry={onApprove} />
      ) : signing ? (
        <RunningLine label="Waiting for your passkey" />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {lists === undefined ? null : (
          <Button
            size="lg"
            className="min-h-11 flex-1"
            disabled={signing}
            onClick={onApprove}
          >
            <KeyRound aria-hidden />
            Approve
          </Button>
        )}
        <Button
          size="lg"
          variant="outline"
          className="min-h-11"
          disabled={signing}
          onClick={onChange}
        >
          Change
        </Button>
      </div>
    </section>
  )
}
