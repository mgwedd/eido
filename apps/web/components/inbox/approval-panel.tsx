"use client"

import * as React from "react"
import { KeyRound } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import { ApprovalLines } from "@/components/inbox/approval-lines"
import { WaitDot } from "@/components/inbox/marks"
import { RunningLine } from "@/components/trace-lines"
import type { SortApproval } from "@/lib/inbox/approval"
import { clearWords, count } from "@/lib/inbox/words"

/**
 * What the passkey signs, account by account, read from the approvals themselves. It stands on
 * screen while the prompt is up, and waits here when the prompt was closed.
 */
export function ApprovalPanel({
  approvals,
  signing,
  accountName,
  notice,
  onApprove,
  onChange,
}: {
  approvals: readonly SortApproval[]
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
      {approvals.map((approval) => (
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
          <ApprovalLines groups={approval.groups} />
        </div>
      ))}
      <p className="text-sm text-muted-foreground">
        Undo works for 30 days. Nothing is deleted.
      </p>
      {notice}
      {signing ? <RunningLine label="Waiting for your passkey" /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="lg"
          className="min-h-11 flex-1"
          disabled={signing}
          onClick={onApprove}
        >
          <KeyRound aria-hidden />
          Approve
        </Button>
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
