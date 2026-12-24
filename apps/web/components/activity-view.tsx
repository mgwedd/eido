"use client"

import {
  CircleSlash,
  Logs,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  TriangleAlert,
  WifiOff,
} from "lucide-react"
import * as React from "react"
import Link from "next/link"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@eido/ui/components/trace"
import { ActivityRowsSkeleton } from "@/components/skeletons"
import { ActivityHistory } from "@/components/activity-history"
import { ExecOutcomeSection } from "@/components/exec-outcome-section"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { UndoControl } from "@/components/undo-control"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  ACTOR_LABEL,
  ROW_KIND_LABEL,
  chainBrokenMessage,
  formatAction,
  formatTime,
  formatTimestamp,
  groupByDay,
  intentHref,
  intentIdOf,
  loadAudit,
  loadChain,
  mergePage,
  mergeRefresh,
  nextCursor,
  rowKind,
  shortHash,
  type AuditEntry,
  type ChainLoad,
  type RowKind,
} from "@/lib/activity"

type ChainState =
  { status: "loading" } | Exclude<ChainLoad, { status: "unauthenticated" }>

type ListState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "offline" }
  | {
      status: "ready"
      entries: AuditEntry[]
      /** The lowest seq loaded when the gate has more; null on the last page. */
      cursor: number | null
      more: "idle" | "loading" | "error"
    }

function signedOut() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

function useChain() {
  const [state, setState] = React.useState<ChainState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadChain(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      setState(next)
    })
    return () => controller.abort()
  }, [attempt])
  const verify = React.useCallback(() => {
    // Never keep a stale green banner while a new check runs.
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  return { state, verify }
}

function useAuditList() {
  const [state, setState] = React.useState<ListState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadAudit(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      if (next.status !== "ready") return setState(next)
      setState({
        status: "ready",
        entries: next.entries,
        cursor: nextCursor(next.entries, next.nextBefore),
        more: "idle",
      })
    })
    return () => controller.abort()
  }, [attempt])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])

  const inFlight = React.useRef(false)
  const loadMore = React.useCallback(
    (current: Extract<ListState, { status: "ready" }>) => {
      if (current.cursor === null || inFlight.current) return
      inFlight.current = true
      setState({ ...current, more: "loading" })
      void loadAudit(new AbortController().signal, current.cursor).then(
        (next) => {
          inFlight.current = false
          if (next.status === "unauthenticated") return signedOut()
          if (next.status !== "ready")
            return setState({ ...current, more: "error" })
          const entries = mergePage(current.entries, next.entries)
          setState({
            status: "ready",
            entries,
            cursor: nextCursor(entries, next.nextBefore),
            more: "idle",
          })
        }
      )
    },
    []
  )

  /** Re-reads the first page into the list; a failed read leaves the list as it is. */
  const refresh = React.useCallback(() => {
    void loadAudit(new AbortController().signal).then((next) => {
      if (next.status === "unauthenticated") return signedOut()
      if (next.status !== "ready") return
      setState((current) =>
        current.status === "ready"
          ? {
              ...current,
              ...mergeRefresh(
                current.entries,
                current.cursor,
                next.entries,
                next.nextBefore
              ),
            }
          : current
      )
    })
  }, [])
  useRefreshOnReturn(state.status === "ready" ? refresh : retry)
  return { state, retry, loadMore, refresh }
}

function ChainBanner({
  state,
  onVerify,
}: {
  state: ChainState
  onVerify: () => void
}) {
  const verifyButton = (label: string) => (
    <Button
      variant="outline"
      onClick={onVerify}
      className="min-h-11 self-start md:self-auto"
    >
      <RefreshCw aria-hidden data-icon="inline-start" />
      {label}
    </Button>
  )
  if (state.status === "loading")
    return (
      <div className="flex min-h-11 items-center">
        <RunningLine label="Verifying audit chain…" />
      </div>
    )
  if (state.status === "ready" && !state.chain.ok)
    return (
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <Alert variant="destructive" role="alert">
          <ShieldAlert aria-hidden />
          <AlertDescription>{chainBrokenMessage(state.chain)}</AlertDescription>
        </Alert>
        {verifyButton("Verify again")}
      </div>
    )
  if (state.status === "ready" && state.chain.ok)
    return (
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <Alert role="status">
          <ShieldCheck aria-hidden />
          <AlertDescription>
            Audit chain verified · {state.chain.rows}{" "}
            {state.chain.rows === 1 ? "entry" : "entries"}
          </AlertDescription>
        </Alert>
        {verifyButton("Verify again")}
      </div>
    )
  return (
    <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
      <Alert role="status">
        <ShieldQuestion aria-hidden />
        <AlertDescription>Chain status unavailable</AlertDescription>
      </Alert>
      <Button
        variant="outline"
        onClick={onVerify}
        className="min-h-11 self-start md:self-auto"
      >
        Retry
      </Button>
    </div>
  )
}

const ACTOR_STYLE: Record<AuditEntry["displayActor"], string> = {
  you: "border-confirm-border text-confirm-foreground",
  auto: "border-status-ok/40 text-status-ok",
  gate: "text-muted-foreground",
}

const KIND_ICON: Record<RowKind, React.ReactNode> = {
  alert: <TriangleAlert />,
  refused: <CircleSlash />,
  normal: <Logs />,
}

/** One audit row as a tool line: what happened, who did it and when. It opens to the exact time and the whole hash. */
function ActivityRow({
  entry,
  onUndoSettled,
}: {
  entry: AuditEntry
  onUndoSettled: () => void
}) {
  const kind = rowKind(entry.action)
  const label = ROW_KIND_LABEL[kind]
  const intentId = intentIdOf(entry)
  return (
    <li
      data-kind={kind}
      className="flex items-start justify-between gap-3 border-b px-1 py-1"
    >
      <TraceCollapsible className="flex-1">
        <TraceCollapsibleTrigger className="min-h-11">
          <TraceLine className="items-start">
            <TraceIcon className={label ? "mt-0.5 text-status-warn" : "mt-0.5"}>
              {KIND_ICON[kind]}
            </TraceIcon>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              {label ? (
                <span className="text-xs font-medium text-status-warn">
                  {label}
                </span>
              ) : null}
              <TraceTitle className="font-mono break-all whitespace-normal text-foreground">
                {formatAction(entry.action)}
              </TraceTitle>
              <span
                className={`rounded-full border px-2 text-xs ${ACTOR_STYLE[entry.displayActor]}`}
              >
                {ACTOR_LABEL[entry.displayActor]}
              </span>
              <time
                dateTime={entry.ts}
                className="font-mono text-xs tabular-nums"
              >
                {formatTime(entry.ts)}
              </time>
            </span>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 pl-6 text-sm text-muted-foreground">
          {intentId ? (
            <Link
              href={intentHref(intentId)}
              className="inline-flex min-h-11 min-w-0 items-center break-all underline underline-offset-2 md:min-h-7"
              aria-label={`History of ${entry.target}`}
            >
              {entry.target}
            </Link>
          ) : (
            <span className="min-w-0 break-all">{entry.target}</span>
          )}
          <span className="font-mono text-xs tabular-nums">
            {shortHash(entry.detailHash)}
          </span>
        </div>
        <TraceCollapsibleContent>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <dt>Time</dt>
            <dd className="text-foreground tabular-nums">
              {formatTimestamp(entry.ts)}
            </dd>
            <dt>Hash</dt>
            <dd className="font-mono break-all text-foreground">
              {entry.detailHash}
            </dd>
          </dl>
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {entry.undo === "none" ? null : (
        <div className="flex min-h-11 shrink-0 items-center">
          <UndoControl
            executionId={entry.target}
            projection={entry.undo}
            onSettled={onUndoSettled}
            onSignedOut={signedOut}
          />
        </div>
      )}
    </li>
  )
}

function EntryGroups({
  entries,
  onUndoSettled,
}: {
  entries: readonly AuditEntry[]
  onUndoSettled: () => void
}) {
  const groups = groupByDay(entries)
  return (
    <div className="flex flex-col">
      {groups.map((group) => (
        <section key={group.key} aria-labelledby={`day-${group.key}`}>
          <h2
            id={`day-${group.key}`}
            className="sticky top-0 z-10 bg-background px-1 py-2 text-xs font-medium text-muted-foreground"
          >
            {group.label}
          </h2>
          <ul>
            {group.entries.map((entry) => (
              <ActivityRow
                key={entry.seq}
                entry={entry}
                onUndoSettled={onUndoSettled}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

function ActivityBody({
  state,
  onRetry,
  onLoadMore,
  onUndoSettled,
}: {
  state: ListState
  onRetry: () => void
  onLoadMore: () => void
  /** Re-reads the audit log after every undo answer. */
  onUndoSettled: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading activity…
        </p>
        <ActivityRowsSkeleton />
      </>
    )
  if (state.status === "error" || state.status === "offline")
    return (
      <>
        {state.status === "offline" ? (
          <Alert role={undefined}>
            <WifiOff aria-hidden />
            <AlertDescription role="status">
              Offline. Activity is not stored on this device.
            </AlertDescription>
          </Alert>
        ) : (
          <OutcomeLine role="alert">Could not read the audit log.</OutcomeLine>
        )}
        <Button
          variant="outline"
          onClick={onRetry}
          className="min-h-11 self-start"
        >
          Retry
        </Button>
      </>
    )
  if (state.entries.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        No activity yet.
      </p>
    )
  return (
    <>
      <p role="status" className="sr-only">
        {state.entries.length === 1
          ? "1 entry loaded"
          : `${state.entries.length} entries loaded`}
      </p>
      <EntryGroups entries={state.entries} onUndoSettled={onUndoSettled} />
      {state.more === "error" ? (
        <OutcomeLine role="alert">Could not load more entries.</OutcomeLine>
      ) : null}
      {state.cursor !== null ? (
        <Button
          variant="outline"
          onClick={onLoadMore}
          disabled={state.more === "loading"}
          className="min-h-11 self-center"
        >
          {state.more === "loading"
            ? "Loading more…"
            : state.more === "error"
              ? "Retry loading more"
              : "Load more"}
        </Button>
      ) : null}
    </>
  )
}

function ActivityList() {
  const chain = useChain()
  const list = useAuditList()
  return (
    <>
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
      </header>
      <ChainBanner state={chain.state} onVerify={chain.verify} />
      <ExecOutcomeSection onSettled={list.refresh} />
      <ActivityBody
        state={list.state}
        onRetry={list.retry}
        onLoadMore={() => {
          if (list.state.status === "ready") list.loadMore(list.state)
        }}
        onUndoSettled={list.refresh}
      />
    </>
  )
}

/** `/activity`, or `/activity?intent=<id>` for one intent's history. */
function ActivityView({ intentId }: { intentId?: string }) {
  return intentId ? <ActivityHistory intentId={intentId} /> : <ActivityList />
}

export { ActivityBody, ActivityView, ChainBanner }
export type { ChainState, ListState }
