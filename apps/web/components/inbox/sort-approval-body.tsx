"use client"

import * as React from "react"
import type { GateMailSortStatus } from "@eido/schemas"
import { ApprovalLines } from "@/components/inbox/approval-lines"
import { goToUnlock } from "@/components/inbox/use-inbox"
import { OutcomeLine } from "@/components/trace-lines"
import { mailAccountLabel } from "@/lib/connectors"
import { loadSort } from "@/lib/inbox/api"
import {
  sameApprovals,
  sortApproval,
  waitingApproval,
} from "@/lib/inbox/approval"
import { count } from "@/lib/inbox/words"

/** How many senders each group names; the inbox card lists them all. */
const TOP = 3

type Load =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; sort: GateMailSortStatus }

/** The batch as the gate reads it from the list that is signed: it knows the senders. */
function useSort(intentId: string): Load {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  React.useEffect(() => {
    const controller = new AbortController()
    void loadSort(intentId, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok && result.reason === "signed_out") return goToUnlock()
      setLoad(
        result.ok
          ? { status: "ready", sort: result.value }
          : { status: "failed" }
      )
    })
    return () => controller.abort()
  }, [intentId])
  return load
}

function TopSenders({
  group,
}: {
  group: GateMailSortStatus["groups"][number]
}) {
  const top = group.senders.slice(0, TOP)
  const rest = group.senderCount - top.length
  return (
    <ul className="text-xs text-muted-foreground">
      {top.map((sender, index) => (
        <li key={index} className="flex gap-2">
          <bdi className="min-w-0 truncate">
            {sender.address === "" ? "No sender" : sender.address}
          </bdi>
          <span className="shrink-0 tabular-nums">{count(sender.count)}</span>
        </li>
      ))}
      {rest > 0 ? <li>and {count(rest)} more</li> : null}
    </ul>
  )
}

/**
 * What approving an `email.sort` does. The account, groups, counts and changes are the signed
 * payload's own; only the senders are read beside it, from the list its hash names.
 */
export function SortApprovalBody({
  intent,
}: {
  intent: { intentId: string; payload: string }
}) {
  const approval = sortApproval(intent)
  const load = useSort(intent.intentId)
  if (approval === undefined)
    return (
      <OutcomeLine role="alert">Could not read what this clears.</OutcomeLine>
    )
  // Senders of a list that is not the one signed would name the wrong mail.
  const groups =
    load.status === "ready" &&
    sameApprovals([waitingApproval(load.sort)], [approval])
      ? load.sort.groups
      : undefined
  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-sm break-words text-muted-foreground">
          {mailAccountLabel(approval.connector, undefined)}
        </p>
        <ApprovalLines
          groups={approval.groups}
          more={(index) => {
            const group = groups?.[index]
            return group === undefined ? null : <TopSenders group={group} />
          }}
        />
      </div>
      {load.status !== "loading" && groups === undefined ? (
        <OutcomeLine role="alert">Could not load the senders.</OutcomeLine>
      ) : null}
      <p className="text-sm text-muted-foreground">
        Undo works for 30 days. Nothing is deleted.
      </p>
    </div>
  )
}
