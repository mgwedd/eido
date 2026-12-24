"use client"

import * as React from "react"
import type { GateMailSortStatus } from "@eido/schemas"
import {
  ApprovalLines,
  SendersMissing,
} from "@/components/inbox/approval-lines"
import { goToUnlock } from "@/components/inbox/use-inbox"
import { OutcomeLine } from "@/components/trace-lines"
import { mailAccountLabel } from "@/lib/connectors"
import { loadSort } from "@/lib/inbox/api"
import { describes, namesSenders, sortApproval } from "@/lib/inbox/approval"

/** The batch as the gate reads it from the list that is signed; null when it cannot be read. */
function useSort(intentId: string) {
  const [sort, setSort] = React.useState<GateMailSortStatus | null>()
  const [reads, setReads] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadSort(intentId, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok && result.reason === "signed_out") return goToUnlock()
      setSort(result.ok ? result.value : null)
    })
    return () => controller.abort()
  }, [intentId, reads])
  return {
    sort,
    retry: () => {
      setSort(undefined)
      setReads((n) => n + 1)
    },
  }
}

/**
 * What approving an `email.sort` does. The account, groups, counts and changes are the signed
 * payload's own; only the senders are read beside it, from the list its hash names.
 */
export function SortApprovalBody({
  intent,
  onShown,
}: {
  intent: { intentId: string; payload: string }
  /** Whether all that has to be seen before approving is on screen. */
  onShown: (intentId: string, shown: boolean) => void
}) {
  const { intentId } = intent
  const approval = sortApproval(intent)
  const { sort, retry } = useSort(intentId)
  // Senders of a list that is not the one signed would name the wrong mail.
  const list =
    sort &&
    approval !== undefined &&
    describes(sort, approval) &&
    namesSenders(sort)
      ? sort
      : undefined
  const shown = list !== undefined
  React.useEffect(() => {
    onShown(intentId, shown)
    return () => onShown(intentId, false)
  }, [intentId, shown, onShown])

  if (approval === undefined)
    return (
      <OutcomeLine role="alert">Could not read what this clears.</OutcomeLine>
    )
  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-sm break-words text-muted-foreground">
          {mailAccountLabel(approval.connector, undefined)}
        </p>
        <ApprovalLines approval={approval} list={list} />
      </div>
      {shown ? null : (
        <SendersMissing loading={sort === undefined} onRetry={retry} />
      )}
      <p className="text-sm text-muted-foreground">
        Undo works for 30 days. Nothing is deleted.
      </p>
    </div>
  )
}
