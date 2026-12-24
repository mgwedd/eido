"use client"

import Link from "next/link"
import * as React from "react"
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Inbox as InboxIcon,
  KeyRound,
  RefreshCw,
} from "lucide-react"
import type { CoreApiCatchUp, CoreApiCatchUpGroup } from "@eido/schemas"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Progress } from "@eido/ui/components/progress"
import { Skeleton } from "@eido/ui/components/skeleton"
import { ApprovalPanel } from "@/components/inbox/approval-panel"
import { BatchStatus } from "@/components/inbox/batch-status"
import { GroupRow } from "@/components/inbox/group-row"
import { InboxBar, WaitDot } from "@/components/inbox/marks"
import { useInbox, type Inbox, type Notice } from "@/components/inbox/use-inbox"
import { useKeptFocus } from "@/components/inbox/use-kept-focus"
import { OutcomeLine } from "@/components/trace-lines"
import { mailAccountLabel } from "@/lib/connectors"
import { enrolUrl } from "@/lib/enrol"
import { inboxTotal, included, isKept } from "@/lib/inbox/catch-up"
import { clearWords, count, totals } from "@/lib/inbox/words"
import { CONNECTORS_URL, getRepliesUrl } from "@/lib/replies"

const CONNECTOR: Readonly<
  Record<CoreApiCatchUp["accounts"][number]["source"], string>
> = { gmail: "gmail", proton: "proton-mail" }

const LINK_ROW =
  "flex min-h-12 items-center gap-3 rounded-lg text-sm font-medium outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/30"

/** "owner@example.com (Gmail)", or the service alone when it is not clear which address it is. */
function accountNamer(accounts: CoreApiCatchUp["accounts"]) {
  return (connector: string): string => {
    const own = accounts.filter(({ source }) => CONNECTOR[source] === connector)
    return mailAccountLabel(
      connector,
      own.length === 1 ? own[0]?.id : undefined
    )
  }
}

function NoticeLine({ notice }: { notice: Notice | undefined }) {
  if (notice === undefined) return null
  return (
    <div className="flex flex-col gap-1">
      <OutcomeLine
        role={notice.quiet ? "status" : "alert"}
        icon={notice.quiet ? <CircleSlash /> : <CircleAlert />}
      >
        {notice.text}
      </OutcomeLine>
      {notice.lines !== undefined && notice.lines.length > 0 ? (
        <ul className="pl-6 text-sm">
          {notice.lines.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {notice.enroll ? (
        <Link
          href={enrolUrl(window.location.pathname + window.location.search)}
          className={buttonVariants({
            variant: "outline",
            className: "min-h-11 self-start",
          })}
        >
          Enroll this device
        </Link>
      ) : null}
    </div>
  )
}

/** An account that cannot be read or cleared now, and the way to fix it when there is one. */
function Problems({ accounts }: { accounts: CoreApiCatchUp["accounts"] }) {
  const broken = accounts.filter(({ problem }) => problem !== null)
  if (broken.length === 0) return null
  return (
    <ul>
      {broken.map(({ id, source, problem }) => {
        const name = mailAccountLabel(CONNECTOR[source], id)
        return (
          <li key={`${source}:${id}`}>
            {problem === "needs_setup" ? (
              <Link href={CONNECTORS_URL} className={LINK_ROW}>
                <WaitDot />
                <span className="min-w-0 flex-1 break-words">
                  Approve the new setup of {name}
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0" />
              </Link>
            ) : (
              <p className="flex min-h-12 items-center gap-3 text-sm text-destructive">
                <CircleAlert aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 break-words">
                  Can&apos;t reach {name}
                </span>
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function RepliesRow({ replies }: { replies: number }) {
  if (replies === 0) return null
  return (
    <Link href={getRepliesUrl()} className={LINK_ROW}>
      <WaitDot />
      <span className="flex-1">
        {replies === 1 ? "1 reply waits" : `${count(replies)} replies wait`}
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0" />
    </Link>
  )
}

/** How far a read is. It is announced once, not with every number. */
function ReadingLine({
  label,
  progress,
}: {
  label: string
  progress: CoreApiCatchUp["progress"]
}) {
  const id = React.useId()
  return (
    <div className="flex flex-col gap-2">
      <p className="flex justify-between gap-3 text-sm">
        <span id={id} role="status">
          {label}
        </span>
        {progress !== null && progress.total > 0 ? (
          <span className="text-muted-foreground tabular-nums">
            {count(progress.done)} of {count(progress.total)}
          </span>
        ) : null}
      </p>
      <Progress
        aria-labelledby={id}
        value={
          progress === null || progress.total === 0
            ? null
            : Math.min(100, (progress.done / progress.total) * 100)
        }
        className="[&_[data-slot=progress-indicator]]:motion-reduce:transition-none"
      />
    </div>
  )
}

function Groups({
  inbox,
  data,
  full,
}: {
  inbox: Inbox
  data: CoreApiCatchUp
  full: boolean
}) {
  const [openId, setOpenId] = React.useState<string>()
  const [showKept, setShowKept] = React.useState(full)
  const visible = data.groups.filter(
    (group) => group.count > 0 || group.id === openId
  )
  const bulk = visible.filter((group) => !isKept(group))
  const kept = visible.filter(isKept)
  // A group that Clear covers is always on screen.
  const keptOpen = showKept || kept.some(({ on }) => on)
  const staying = kept
    .filter(({ on }) => !on)
    .reduce((sum, group) => sum + group.count, 0)
  const row = (group: CoreApiCatchUpGroup) => (
    <GroupRow
      key={group.id}
      group={group}
      data={data}
      open={openId === group.id}
      disabled={inbox.busy}
      onOpen={(open) => setOpenId(open ? group.id : undefined)}
      onSave={inbox.save}
    />
  )
  return (
    <div className="flex flex-col divide-y">
      {bulk.length > 0 ? (
        <ul aria-label="Groups" className="divide-y">
          {bulk.map(row)}
        </ul>
      ) : null}
      {kept.length > 0 ? (
        <Collapsible open={keptOpen} onOpenChange={setShowKept}>
          <CollapsibleTrigger className="group/kept flex min-h-14 w-full items-center gap-3 rounded-lg text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30">
            <span className="flex-1">Stays in your inbox</span>
            <span className="tabular-nums">{count(staying)}</span>
            <ChevronDown
              aria-hidden
              className="size-4 shrink-0 transition-transform group-data-panel-open/kept:rotate-180 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul aria-label="Stays in your inbox" className="divide-y border-t">
              {kept.map(row)}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  )
}

function Sorted({
  inbox,
  data,
  full,
}: {
  inbox: Inbox
  data: CoreApiCatchUp
  full: boolean
}) {
  const covered = included(data.groups)
  const total = inboxTotal(data)
  const { leave } = totals(covered)
  return (
    <>
      <InboxBar stay={Math.max(0, total - leave)} leave={leave} />
      {data.state === "sorting" ? (
        <ReadingLine label="Still sorting" progress={data.progress} />
      ) : null}
      <Groups inbox={inbox} data={data} full={full} />
      <NoticeLine notice={inbox.notice} />
      {covered.length > 0 ? (
        <Button
          size="lg"
          className="h-auto min-h-12 w-full py-2.5 text-base whitespace-normal @3xl:w-auto @3xl:self-start @3xl:px-8"
          disabled={inbox.busy}
          onClick={() => void inbox.clear()}
        >
          <KeyRound aria-hidden />
          {inbox.busy ? (
            <span role="status">Preparing…</span>
          ) : (
            clearWords(covered)
          )}
        </Button>
      ) : null}
    </>
  )
}

function ReadAgain({ inbox, readAt }: { inbox: Inbox; readAt: string | null }) {
  return (
    <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
      {readAt === null ? null : (
        <span>
          Read{" "}
          {new Intl.DateTimeFormat("en-US", {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          }).format(new Date(readAt))}
        </span>
      )}
      <Button
        variant="ghost"
        size="icon"
        className="size-11"
        disabled={inbox.busy}
        aria-label="Read the inbox again"
        onClick={() => void inbox.readAgain()}
      >
        <RefreshCw aria-hidden />
      </Button>
    </div>
  )
}

/** The inbox itself: nothing connected, not read, being read, empty, or sorted into groups. */
function InboxState({
  inbox,
  data,
  full,
}: {
  inbox: Inbox
  data: CoreApiCatchUp
  full: boolean
}) {
  if (data.accounts.length === 0 && data.state !== "reading")
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="status" className="text-sm">
          No mail account is connected.
        </p>
        <Link
          href={CONNECTORS_URL}
          className={buttonVariants({ className: "min-h-11" })}
        >
          Connections
        </Link>
      </div>
    )
  if (data.state === "none")
    return (
      <>
        <NoticeLine notice={inbox.notice} />
        <Button
          size="lg"
          className="min-h-12 w-full text-base"
          onClick={() => void inbox.readAgain()}
        >
          Read my inbox
        </Button>
      </>
    )
  if (data.state === "reading")
    return <ReadingLine label="Reading your inbox" progress={data.progress} />
  // An account that cannot be read may still hold mail, so its inbox is not called empty.
  if (inboxTotal(data) === 0)
    return data.accounts.some(({ problem }) => problem !== null) ? (
      <NoticeLine notice={inbox.notice} />
    ) : (
      <>
        <div className="flex flex-col items-center gap-3 py-8">
          <InboxIcon
            aria-hidden
            strokeWidth={1.25}
            className="size-9 text-muted-foreground"
          />
          <p role="status" className="text-lg font-medium">
            Inbox is empty
          </p>
        </div>
        <NoticeLine notice={inbox.notice} />
      </>
    )
  return <Sorted inbox={inbox} data={data} full={full} />
}

/** The card from what it was given: everything it can show, and nothing it loads itself. */
export function InboxView({ inbox, full }: { inbox: Inbox; full: boolean }) {
  const { load, data, active, news, earlier, approval } = inbox
  const focus = useKeptFocus()
  if (load.status === "loading")
    return (
      <div className="flex flex-col gap-4">
        <p role="status" className="sr-only">
          Loading your inbox…
        </p>
        <Skeleton className="h-2.5 w-full" />
        {[0, 1, 2, 3].map((row) => (
          <Skeleton key={row} className="h-12 w-full" />
        ))}
      </div>
    )
  if (load.status === "failed" || data === undefined)
    return (
      <div className="flex flex-col items-start gap-3">
        <OutcomeLine role="alert">Couldn&apos;t load your inbox.</OutcomeLine>
        <Button variant="outline" className="min-h-11" onClick={inbox.retry}>
          Retry
        </Button>
      </div>
    )

  const accountName = accountNamer(data.accounts)
  const batch = (status: (typeof active)[number]) => (
    <BatchStatus
      key={status.intentId}
      status={status}
      name={mailAccountLabel(status.connector, undefined)}
      onAct={(action, group) => inbox.act(status.intentId, action, group)}
    />
  )
  const moving = active.length > 0
  return (
    <div
      role="group"
      aria-label="Inbox"
      tabIndex={-1}
      className="@container outline-none"
      {...focus}
    >
      <div className="flex flex-col gap-4">
        {inbox.gateOffline ? (
          <OutcomeLine role="alert">
            Can&apos;t reach eido&apos;s gate. Trying again.
          </OutcomeLine>
        ) : null}
        {active.map(batch)}
        {news.map(batch)}
        <Problems accounts={data.accounts} />
        {moving ? (
          <NoticeLine notice={inbox.notice} />
        ) : approval !== undefined ? (
          <ApprovalPanel
            approvals={approval.approvals}
            lists={approval.lists}
            signing={approval.signing}
            accountName={accountName}
            notice={<NoticeLine notice={inbox.notice} />}
            onApprove={() => void inbox.approve()}
            onChange={() => void inbox.change()}
          />
        ) : (
          <InboxState inbox={inbox} data={data} full={full} />
        )}
        <RepliesRow replies={data.replies} />
        {earlier.length > 0 ? (
          <Collapsible>
            <CollapsibleTrigger className="group/earlier flex min-h-11 w-full items-center gap-3 rounded-lg text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30">
              <span className="flex-1">Cleared before</span>
              <span className="tabular-nums">{count(earlier.length)}</span>
              <ChevronDown
                aria-hidden
                className="size-4 shrink-0 transition-transform group-data-panel-open/earlier:rotate-180 motion-reduce:transition-none"
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="flex flex-col gap-4 pt-2">
                {earlier.map(batch)}
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
        {!moving &&
        approval === undefined &&
        data.accounts.length > 0 &&
        (data.state === "ready" || data.state === "sorting") ? (
          <ReadAgain inbox={inbox} readAt={data.readAt} />
        ) : null}
      </div>
    </div>
  )
}

/**
 * Clears an inbox in one approval: the groups it was sorted into, what happens to each, one
 * passkey, then the progress and the Undo. `params` has no names of its own.
 */
export default function InboxCard({
  size,
}: {
  params: Readonly<Record<string, string>>
  size: "card" | "full"
}) {
  return <InboxView inbox={useInbox()} full={size === "full"} />
}
