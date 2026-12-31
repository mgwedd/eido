"use client"

import * as React from "react"
import { ChevronDown } from "lucide-react"
import type { GateMailSortSenders, GateMailSortStatus } from "@eido/schemas"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { useFolded, useShared } from "@/components/approval-parts"
import { ReadProblem } from "@/components/day-section"
import { Exact } from "@/components/exact"
import { useListPages } from "@/components/inbox/use-list-pages"
import { InfoTip } from "@/components/info-tip"
import { LoadMore } from "@/components/list-parts"
import { RunningLine } from "@/components/trace-lines"
import { displayName } from "@/lib/connectors"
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
          <span className="min-w-0 break-all">
            {address === "" ? "No sender" : <Exact>{address}</Exact>}
          </span>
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
  onFolded,
}: {
  intentId: string
  /** The group's place in the approval, which is what the gate knows it by. */
  index: number
  group: GateMailSortStatus["groups"][number]
  /** How many of its senders are not on screen. */
  onFolded: (index: number, senders: number) => void
}) {
  const [open, setOpen] = React.useState(false)
  const { loaded, status, next, more } = useListPages((offset, signal) =>
    loadSortSenders(intentId, index, offset, signal)
  )
  const top = senders.slice(0, TOP)
  const named = new Set(top.map(({ address }) => address))
  const rest = loaded
    .flatMap((page) => page.senders)
    .filter(({ address }) => !named.has(address))
  const folded = Math.max(
    0,
    senderCount - top.length - (open ? rest.length : 0)
  )
  React.useEffect(() => {
    onFolded(index, folded)
    return () => onFolded(index, 0)
  }, [onFolded, index, folded])
  const all = `${count(senderCount)} senders`
  return (
    <div className="text-xs text-muted-foreground">
      <SenderLines senders={top} />
      {senderCount > top.length ? (
        <Collapsible
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (next && loaded.length === 0) void more()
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
            <SenderLines senders={rest} />
            <LoadMore
              more={status}
              hasNext={status !== "idle" || next !== null}
              onLoadMore={() => void more(next ?? undefined)}
            />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  )
}

/** The groups of one approval, each with its number, everything that happens to it and its senders. */
export function ApprovalLines({
  approval: { intentId, connector, groups },
  list,
}: {
  approval: SortApproval
  /** What the gate reads from the list this approval signs, once it is known to be this one's. */
  list: GateMailSortStatus | undefined
}) {
  const [folded, setFolded] = React.useState<ReadonlyMap<number, number>>(
    () => new Map()
  )
  const onFolded = React.useCallback((index: number, senders: number) => {
    setFolded((current) => new Map(current).set(index, senders))
  }, [])
  const shared = useShared()
  const hidden = [...folded.values()].reduce((sum, senders) => sum + senders, 0)
  const what = shared ? `${displayName(connector)} senders` : "Senders"
  useFolded(hidden === 0 ? null : `${what}, ${count(hidden)} more`)
  return (
    <ul className="divide-y">
      {groups.map((group, index) => {
        const listed = list?.groups[index]
        return (
          <li key={index} className="flex flex-col gap-1 py-2 text-sm">
            <div className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium break-words">
                  <Exact>{group.name}</Exact>
                </span>
                <span className="break-words text-muted-foreground">
                  <Exact>{changeWords(group.change)}</Exact>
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
              <GroupSenders
                intentId={intentId}
                index={index}
                group={listed}
                onFolded={onFolded}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Beside every button that approves clearing mail: it can be taken back. */
export function UndoNote() {
  return (
    <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
      <p>You can undo it for 30 days.</p>
      <InfoTip label="What happens to the mail">
        It stays in your mailbox, where each group says. Nothing is deleted.
      </InfoTip>
    </div>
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
  return loading ? (
    <RunningLine label="Loading the senders…" />
  ) : (
    <ReadProblem text="Couldn't load the senders." onRetry={onRetry} />
  )
}
