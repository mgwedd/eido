"use client"

import * as React from "react"
import { ChevronDown } from "lucide-react"
import type { GateMailSortSenders, GateMailSortStatus } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { MoreButton, usePages } from "@/components/inbox/use-pages"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { loadSortSenders } from "@/lib/inbox/api"
import type { SortApproval } from "@/lib/inbox/approval"
import { changeWords, count, quoted } from "@/lib/inbox/words"

/** How many senders a group names before the rest is asked for. */
const TOP = 3

function SenderLines({ senders }: { senders: GateMailSortSenders["senders"] }) {
  return (
    <ul>
      {senders.map(({ address, count: n }) => (
        <li key={address} className="flex justify-between gap-3">
          {/* Whole, never cut: the end of an address says whose it is. */}
          <bdi className="min-w-0 break-all">{address || "No sender"}</bdi>
          <span className="shrink-0 tabular-nums">{count(n)}</span>
        </li>
      ))}
    </ul>
  )
}

/** Who a group's mail is from, as the gate reads it from the list that is signed. */
function GroupSenders({
  intentId,
  index,
  group: { name, senders, senderCount },
}: {
  intentId: string
  /** The group's place in the approval, which is what the gate knows it by. */
  index: number
  group: GateMailSortStatus["groups"][number]
}) {
  const { loaded, status, next, more } = usePages((offset, signal) =>
    loadSortSenders(intentId, index, offset, signal)
  )
  const top = senders.slice(0, TOP)
  const named = new Set(top.map(({ address }) => address))
  const all = `${count(senderCount)} senders`
  return (
    <div className="text-xs text-muted-foreground">
      <SenderLines senders={top} />
      {senderCount > top.length ? (
        <Collapsible
          onOpenChange={(open) => {
            if (open && loaded.length === 0) void more()
          }}
        >
          <CollapsibleTrigger
            aria-label={`${all} in ${quoted(name)}`}
            className="group/senders flex min-h-11 items-center gap-1 rounded-lg outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30"
          >
            {all}
            <ChevronDown
              aria-hidden
              className="size-3.5 transition-transform group-data-panel-open/senders:rotate-180 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col">
            <SenderLines
              senders={loaded
                .flatMap((page) => page.senders)
                .filter(({ address }) => !named.has(address))}
            />
            {status !== "idle" || next !== null ? (
              <MoreButton
                status={status}
                onClick={() => void more(next ?? undefined)}
              >
                More senders
              </MoreButton>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  )
}

/** The groups of one approval, each with its number, everything that happens to it and its senders. */
export function ApprovalLines({
  approval: { intentId, groups },
  list,
}: {
  approval: SortApproval
  /** What the gate reads from the list this approval signs, once it is known to be this one's. */
  list: GateMailSortStatus | undefined
}) {
  return (
    <ul className="divide-y">
      {groups.map((group, index) => {
        const listed = list?.groups[index]
        return (
          <li key={index} className="flex flex-col gap-1 py-2 text-sm">
            <div className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium break-words">
                  <bdi>{group.name}</bdi>
                </span>
                <span className="break-words text-muted-foreground">
                  {changeWords(group.change)}
                </span>
              </div>
              <div className="flex shrink-0 flex-col items-end tabular-nums">
                <span className="font-medium">{count(group.count)}</span>
                {listed !== undefined && listed.starred > 0 ? (
                  <span className="text-muted-foreground">
                    {count(listed.starred)} starred
                  </span>
                ) : null}
              </div>
            </div>
            {listed === undefined ? null : (
              <GroupSenders intentId={intentId} index={index} group={listed} />
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** In place of Approve, while the senders are not on screen. */
export function SendersMissing({
  loading,
  onRetry,
}: {
  loading: boolean
  onRetry: () => void
}) {
  if (loading) return <RunningLine label="Loading the senders" />
  return (
    <div className="flex flex-col items-start gap-2">
      <OutcomeLine role="alert">Could not load the senders.</OutcomeLine>
      <Button variant="outline" className="min-h-11" onClick={onRetry}>
        Retry
      </Button>
    </div>
  )
}
