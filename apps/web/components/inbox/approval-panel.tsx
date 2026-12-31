"use client"

import * as React from "react"
import type { GateMailSortStatus } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Folds, NotShown, SharedProvider } from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import {
  ApprovalLines,
  SendersMissing,
  UndoNote,
} from "@/components/inbox/approval-lines"
import { Dot } from "@/components/things/marks"
import { RunningLine } from "@/components/trace-lines"
import { useReachability } from "@/components/reachability"
import { NEXT_FOCUS } from "@/hooks/use-kept-focus"
import { useSecondPressOver } from "@/hooks/use-second-press"
import type { SortApproval } from "@/lib/inbox/approval"
import { clearVerb, clearWords, count } from "@/lib/inbox/words"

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
  onApprove: () => Promise<void>
  onChange: () => void
}) {
  const id = React.useId()
  const groups = approvals.flatMap((approval) => approval.groups)
  // It may take the place of the groups by itself, when another card or device asked for it.
  const pressable = useSecondPressOver(
    lists === undefined
      ? null
      : approvals.map(({ intentId }) => intentId).join(),
    true
  )
  const offline = useReachability() === "unreachable"
  return (
    <Folds>
      <section
        aria-labelledby={id}
        className="flex flex-col gap-3 rounded-xl border-2 border-dashed border-wait p-4"
      >
        <h3
          id={id}
          {...{ [NEXT_FOCUS]: "" }}
          tabIndex={-1}
          className="flex items-center gap-2.5 text-base font-semibold outline-none"
        >
          <Dot mark="waits" />
          {clearWords(groups)}
        </h3>
        <SharedProvider value={approvals.length > 1}>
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
        </SharedProvider>
        <UndoNote />
        {notice}
        {lists === undefined ? (
          <SendersMissing loading={signing} onRetry={() => void onApprove()} />
        ) : signing ? (
          // The button says that it waits for the passkey; this is for a screen reader then.
          <div className="sr-only">
            <RunningLine label="Waiting for your passkey" />
          </div>
        ) : null}
        <NotShown />
        <div className="flex flex-wrap gap-2">
          {lists === undefined ? null : (
            <ConfirmButton
              strength="passkey"
              action={clearVerb(groups)}
              size="lg"
              className="min-h-11 flex-1"
              busy={signing}
              disabled={!pressable || offline}
              onConfirm={onApprove}
            />
          )}
          <Button
            size="lg"
            variant="outline"
            className="min-h-11"
            disabled={signing || (lists !== undefined && !pressable)}
            onClick={onChange}
          >
            Change
          </Button>
        </div>
      </section>
    </Folds>
  )
}
