"use client"

import * as React from "react"
import type { GateMailSortStatus, GatePrepareApproval } from "@eido/schemas"
import {
  ApprovalLines,
  SendersMissing,
  UndoNote,
} from "@/components/inbox/approval-lines"
import { ProblemLine } from "@/components/trace-lines"
import {
  Fact,
  Facts,
  goToUnlock,
  useBodyLoaded,
} from "@/components/approval-parts"
import { displayName } from "@/lib/connectors"
import { loadSort } from "@/lib/inbox/api"
import { describes, namesSenders, sortApproval } from "@/lib/inbox/approval"
import { otherFields, parsePayload } from "@/lib/queue/card"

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
}: {
  intent: Pick<GatePrepareApproval, "intentId" | "kind" | "payload">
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
  useBodyLoaded(intentId, shown)

  if (approval === undefined)
    return <ProblemLine>Couldn&apos;t read what this clears.</ProblemLine>
  return (
    <div className="flex flex-col gap-3">
      <Facts>
        <Fact label="Account">{displayName(approval.connector)}</Fact>
        {otherFields(
          intent.kind,
          parsePayload(intent.payload)?.beside ?? {}
        ).map((field) => (
          <Fact key={field.label} label={field.label}>
            {field.value}
          </Fact>
        ))}
      </Facts>
      <ApprovalLines approval={approval} list={list} />
      {shown ? null : (
        <SendersMissing loading={sort === undefined} onRetry={retry} />
      )}
      <UndoNote />
    </div>
  )
}
