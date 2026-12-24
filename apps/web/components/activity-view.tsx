"use client"

import {
  ArrowLeft,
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
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Switch } from "@eido/ui/components/switch"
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
import { ActivityRun, UndoRun } from "@/components/activity-run"
import { ExecOutcomeSection } from "@/components/exec-outcome-section"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { UndoControl } from "@/components/undo-control"
import {
  useRefreshOnReturn,
  useRetryOnReturn,
} from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  ACTOR_LABEL,
  ROW_KIND_LABEL,
  chainBrokenMessage,
  entryConnector,
  entryName,
  entryTitle,
  formatDayTime,
  formatTime,
  formatTimestamp,
  groupByDay,
  intentHref,
  intentIdOf,
  loadAudit,
  loadChain,
  loadRun,
  mergePage,
  mergeRefresh,
  nextCursor,
  rowKind,
  type AuditEntry,
  type AuditRun,
  type AuditView,
  type ChainLoad,
  type RunLoad,
  type RowKind,
} from "@/lib/activity"
import {
  activityLines,
  changesText,
  kindsText,
  mergeRuns,
  partyName,
} from "@/lib/activity-runs"
import type { ThingsTodos } from "@/lib/queue/todos"

type ChainState =
  { status: "loading" } | Exclude<ChainLoad, { status: "unauthenticated" }>

type ListState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "offline" }
  | {
      status: "ready"
      entries: AuditEntry[]
      /** The runs those rows belong to, as last read. */
      runs: AuditRun[]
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
  useRetryOnReturn(
    state.status === "error" || state.status === "offline",
    verify
  )
  return { state, verify }
}

function useAuditList() {
  const [state, setState] = React.useState<ListState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const [view, setView] = React.useState<AuditView>("actions")
  // A page asked for before the view changed must not land in the other view's list.
  const shown = React.useRef<AuditView>(view)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadAudit(controller.signal, { view }).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      if (next.status !== "ready") return setState(next)
      setState({
        status: "ready",
        entries: next.entries,
        runs: next.runs,
        cursor: nextCursor(next.entries, next.nextBefore),
        more: "idle",
      })
    })
    return () => controller.abort()
  }, [attempt, view])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])

  const inFlight = React.useRef(false)
  const show = React.useCallback((next: AuditView) => {
    shown.current = next
    inFlight.current = false
    setState({ status: "loading" })
    setView(next)
  }, [])

  const loadMore = React.useCallback(
    (current: Extract<ListState, { status: "ready" }>) => {
      if (current.cursor === null || inFlight.current) return
      inFlight.current = true
      setState({ ...current, more: "loading" })
      void loadAudit(new AbortController().signal, {
        view,
        before: current.cursor,
      }).then((next) => {
        if (shown.current !== view) return
        inFlight.current = false
        if (next.status === "unauthenticated") return signedOut()
        if (next.status !== "ready")
          return setState({ ...current, more: "error" })
        const entries = mergePage(current.entries, next.entries)
        setState({
          status: "ready",
          entries,
          runs: mergeRuns(current.runs, next.runs),
          cursor: nextCursor(entries, next.nextBefore),
          more: "idle",
        })
      })
    },
    [view]
  )

  /** Re-reads the first page into the list; a failed read leaves the list as it is. */
  const refresh = React.useCallback(() => {
    void loadAudit(new AbortController().signal, { view }).then((next) => {
      if (next.status === "unauthenticated") return signedOut()
      if (next.status !== "ready" || shown.current !== view) return
      setState((current) =>
        current.status === "ready"
          ? {
              ...current,
              runs: mergeRuns(current.runs, next.runs),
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
  }, [view])
  useRefreshOnReturn(state.status === "ready" ? refresh : retry)
  return { state, retry, loadMore, refresh, view, show }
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

/** One audit row as a tool line: what happened, who did it and when. It opens to the exact time, the code, the id and the hash. */
function ActivityRow({
  entry,
  todos,
  onUndoSettled,
}: {
  entry: AuditEntry
  /** What Things calls the to-dos the rows name by id. */
  todos: ThingsTodos
  onUndoSettled: () => void
}) {
  const kind = rowKind(entry.action)
  const label = ROW_KIND_LABEL[kind]
  const intentId = intentIdOf(entry)
  const connector = entryConnector(entry)
  const name = entryName(entry, todos)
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
              <TraceTitle className="whitespace-normal text-foreground">
                {entryTitle(entry)}
              </TraceTitle>
              {name === undefined ? null : (
                <span className="min-w-0 break-words">{name}</span>
              )}
              {connector ? <span>{connector}</span> : null}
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
        <TraceCollapsibleContent>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <dt>Time</dt>
            <dd className="text-foreground tabular-nums">
              {formatTimestamp(entry.ts)}
            </dd>
            <dt>Code</dt>
            <dd className="font-mono break-all text-foreground">
              {entry.action}
            </dd>
            <dt>ID</dt>
            <dd className="break-all text-foreground">{entry.target}</dd>
            <dt>Hash</dt>
            <dd className="font-mono break-all text-foreground">
              {entry.detailHash}
            </dd>
          </dl>
          {intentId ? (
            <Link
              href={intentHref(intentId)}
              className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-2 md:pointer-fine:min-h-7"
            >
              See every step
            </Link>
          ) : null}
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {entry.undo === "none" ? null : (
        <div className="flex min-h-11 shrink-0 items-center">
          <UndoControl
            executionId={entry.target}
            name={name ?? entryTitle(entry)}
            projection={entry.undo}
            onSettled={onUndoSettled}
            onSignedOut={signedOut}
          />
        </div>
      )}
    </li>
  )
}

/** The rows of an opened run, which names its to-dos as the rest of the list does. */
function RunRows({
  entries,
  onUndoSettled,
}: {
  entries: readonly AuditEntry[]
  onUndoSettled: () => void
}) {
  const todos = useThingsTodos(entries)
  return entries.map((entry) => (
    <ActivityRow
      key={entry.seq}
      entry={entry}
      todos={todos}
      onUndoSettled={onUndoSettled}
    />
  ))
}

function EntryGroups({
  entries,
  runs,
  onUndoSettled,
}: {
  entries: readonly AuditEntry[]
  runs: readonly AuditRun[]
  onUndoSettled: () => void
}) {
  const lines = React.useMemo(
    () => activityLines(entries, runs),
    [entries, runs]
  )
  const runAt = new Map(lines.map(({ entry, run }) => [entry, run]))
  const groups = groupByDay(lines.map(({ entry }) => entry))
  const todos = useThingsTodos(entries)
  const row = (entry: AuditEntry) => (
    <ActivityRow
      key={entry.seq}
      entry={entry}
      todos={todos}
      onUndoSettled={onUndoSettled}
    />
  )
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
            {group.entries.map((entry) => {
              const run = runAt.get(entry)
              return run === undefined ? (
                row(entry)
              ) : (
                <ActivityRun
                  key={run.of.id}
                  run={run.of}
                  entries={run.entries}
                  todos={todos}
                  onSettled={onUndoSettled}
                  onSignedOut={signedOut}
                >
                  {(changes) => (
                    <RunRows entries={changes} onUndoSettled={onUndoSettled} />
                  )}
                </ActivityRun>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

function ActivityBody({
  state,
  view = "actions",
  onRetry,
  onLoadMore,
  onUndoSettled,
}: {
  state: ListState
  view?: AuditView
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
        {view === "all"
          ? "No activity yet."
          : "Nothing done yet. Turn on Show reads to see what Eido looked at."}
      </p>
    )
  return (
    <>
      <p role="status" className="sr-only">
        {state.entries.length === 1
          ? "1 entry loaded"
          : `${state.entries.length} entries loaded`}
      </p>
      <EntryGroups
        entries={state.entries}
        runs={state.runs}
        onUndoSettled={onUndoSettled}
      />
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
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
        <Field orientation="horizontal" className="w-auto">
          <FieldLabel
            htmlFor="activity-show-reads"
            className="min-h-11 items-center"
          >
            Show reads
          </FieldLabel>
          <Switch
            id="activity-show-reads"
            checked={list.view === "all"}
            onCheckedChange={(on) => list.show(on ? "all" : "actions")}
          />
        </Field>
      </header>
      <ChainBanner state={chain.state} onVerify={chain.verify} />
      <ExecOutcomeSection onSettled={list.refresh} />
      <ActivityBody
        state={list.state}
        view={list.view}
        onRetry={list.retry}
        onLoadMore={() => {
          if (list.state.status === "ready") list.loadMore(list.state)
        }}
        onUndoSettled={list.refresh}
      />
    </>
  )
}

type RunState =
  { status: "loading" } | Exclude<RunLoad, { status: "unauthenticated" }>

/** One run by itself, where an alert about many changes leads: all of it, with Undo and Stop. */
function ActivityRunPage({ runId }: { runId: string }) {
  const [state, setState] = React.useState<RunState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadRun(runId, controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      setState((now) =>
        now.status === "ready" && next.status !== "ready" ? now : next
      )
    })
    return () => controller.abort()
  }, [runId, attempt])
  const refresh = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(refresh)
  const todos = useThingsTodos(state.status === "ready" ? state.entries : [])
  const run = state.status === "ready" ? state.run : undefined
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/activity"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Back to Activity
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">
          {run === undefined
            ? "Changes"
            : `${partyName(run.party)} made ${changesText(run.changes)}`}
        </h1>
        {run === undefined ? null : (
          <p className="text-sm text-muted-foreground">
            {kindsText(run.kinds)} · {formatDayTime(run.to)}
          </p>
        )}
      </header>
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading the changes…
          </p>
          <ActivityRowsSkeleton />
        </>
      ) : null}
      {state.status === "error" || state.status === "offline" ? (
        <>
          <OutcomeLine role="alert">Could not load these changes.</OutcomeLine>
          <Button
            variant="outline"
            onClick={() => {
              setState({ status: "loading" })
              refresh()
            }}
            className="min-h-11 self-start"
          >
            Retry
          </Button>
        </>
      ) : null}
      {state.status === "ready" && state.entries.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Nothing was changed here.
        </p>
      ) : null}
      {state.status === "ready" && run !== undefined ? (
        <UndoRun
          run={run}
          entries={state.entries}
          todos={todos}
          onSettled={refresh}
          onSignedOut={signedOut}
        />
      ) : null}
      {state.status === "ready" && state.entries.length > 0 ? (
        <ul className="flex flex-col">
          <RunRows entries={state.entries} onUndoSettled={refresh} />
        </ul>
      ) : null}
    </>
  )
}

/**
 * `/activity`, `/activity?intent=<id>` for one change's history, or `/activity?run=<id>` for the
 * run a change belongs to.
 */
function ActivityView({
  intentId,
  runId,
}: {
  intentId?: string
  runId?: string
}) {
  if (intentId) return <ActivityHistory intentId={intentId} />
  return runId ? (
    <ActivityRunPage key={runId} runId={runId} />
  ) : (
    <ActivityList />
  )
}

export { ActivityBody, ActivityView, ChainBanner }
export type { ChainState, ListState }
