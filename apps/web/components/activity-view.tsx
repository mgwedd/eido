"use client"

import * as React from "react"
import Link from "next/link"

import { Button } from "@eido/ui/components/button"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Switch } from "@eido/ui/components/switch"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
} from "@eido/ui/components/trace"
import { ActivityHistory } from "@/components/activity-history"
import { ActivityRun, UndoRun } from "@/components/activity-run"
import {
  DaySection,
  FoldButton,
  OpenRow,
  ReadProblem,
} from "@/components/day-section"
import { DeedLines } from "@/components/deed-row"
import {
  ExecOutcomeSection,
  useNotRun,
} from "@/components/exec-outcome-section"
import { LoadMore } from "@/components/list-parts"
import { ActivityRowsSkeleton } from "@/components/skeletons"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { RunningLine } from "@/components/trace-lines"
import { UndoControl } from "@/components/undo-control"
import { signedOut, useRead } from "@/hooks/use-read"
import {
  useRefreshOnReturn,
  useRetryOnReturn,
} from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { useWorkChanged } from "@/hooks/use-work-changed"
import {
  ROW_KIND_LABEL,
  chainBrokenMessage,
  dayTimeWithin,
  entryConnector,
  entryName,
  entryTitle,
  formatDayTime,
  formatTime,
  formatTimestamp,
  groupByDay,
  intentHref,
  intentIdOf,
  latestDeeds,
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
} from "@/lib/activity"
import {
  activityLines,
  actorText,
  changesText,
  kindsText,
  mergeRuns,
  partyName,
  type ActivityLine,
} from "@/lib/activity-runs"
import { loadStandings } from "@/lib/connector-trouble"
import { thingHref } from "@/lib/things"
import { stoppedConnections } from "@/lib/today-connectors"
import { loadWaiting } from "@/lib/today-needs"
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
  const changed = useWorkChanged(refresh)
  /** Something was undone or settled here. */
  const settled = React.useCallback(() => {
    refresh()
    changed()
  }, [refresh, changed])
  return { state, retry, loadMore, settled, view, show }
}

/** Whether the record of every step still holds, and the way to check it again. */
function ChainBanner({
  state,
  onVerify,
}: {
  state: ChainState
  onVerify: () => void
}) {
  if (state.status === "loading")
    return (
      <div className="flex min-h-14 items-center">
        <RunningLine label="Checking the record…" />
      </div>
    )
  const read = state.status === "ready"
  const broken = read && !state.chain.ok ? state.chain : null
  return (
    <ThingRow
      mark={<Dot mark={broken !== null ? "stopped" : read ? "so" : "past"} />}
      title={
        broken !== null ? (
          <p role="alert" className="text-destructive">
            {chainBrokenMessage(broken)}
          </p>
        ) : (
          <p role="status">
            {read && state.chain.ok
              ? `The record is complete and unaltered, ${String(state.chain.rows)} ${state.chain.rows === 1 ? "entry" : "entries"}`
              : "Couldn't check the record"}
          </p>
        )
      }
    >
      <Button variant="outline" onClick={onVerify} className="min-h-11">
        {read ? "Check again" : "Retry"}
      </Button>
    </ThingRow>
  )
}

/** One entry of the record: what happened, who did it and when. It opens to the exact time, the code, the id and the hash. */
function ActivityRow({
  entry,
  party,
  todos,
  onUndoSettled,
}: {
  entry: AuditEntry
  /** Who made the run it is one of. */
  party?: string | undefined
  /** What Things calls the to-dos the rows name by id. */
  todos: ThingsTodos
  onUndoSettled: () => void
}) {
  const kind = rowKind(entry.action)
  const label = ROW_KIND_LABEL[kind]
  const intentId = intentIdOf(entry)
  const connector = entryConnector(entry)
  const name = entryName(entry, todos)
  const title = entryTitle(entry)
  return (
    <li data-kind={kind} className="flex items-start gap-3">
      <TraceCollapsible className="flex-1">
        <TraceCollapsibleTrigger className="w-full text-foreground underline-offset-4 hover:underline">
          <ThingRow
            mark={
              <Dot
                mark={
                  label !== null
                    ? "stopped"
                    : entry.undo === "done"
                      ? "past"
                      : "so"
                }
              />
            }
            title={name ?? title}
            detail={
              <>
                {label === null ? null : (
                  <span className="text-destructive">{label}, </span>
                )}
                {name === undefined ? null : `${title}, `}
                {connector === null ? null : `${connector}, `}
                {actorText(entry, party)},{" "}
                <time dateTime={entry.ts}>{formatTime(entry.ts)}</time>
              </>
            }
          />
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
              className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
            >
              See every step
            </Link>
          ) : null}
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {entry.undo === "none" ? null : (
        <div className="flex min-h-14 shrink-0 items-center">
          <UndoControl
            executionId={entry.target}
            name={name ?? title}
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
  party,
  onUndoSettled,
}: {
  entries: readonly AuditEntry[]
  party: string
  onUndoSettled: () => void
}) {
  const todos = useThingsTodos(entries)
  return entries.map((entry) => (
    <ActivityRow
      key={entry.seq}
      entry={entry}
      party={party}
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
    <div className="flex flex-col gap-6">
      {groups.map((group) => (
        <DaySection key={group.key} title={group.label}>
          <ul className="flex flex-col divide-y">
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
                >
                  {(changes) => (
                    <RunRows
                      entries={changes}
                      party={run.of.party}
                      onUndoSettled={onUndoSettled}
                    />
                  )}
                </ActivityRun>
              )
            })}
          </ul>
        </DaySection>
      ))}
    </div>
  )
}

/** The record while it is being read, or could not be. */
function ListNotReady({
  state,
  onRetry,
}: {
  state: Exclude<ListState, { status: "ready" }>
  onRetry: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading what eido did…
        </p>
        <ActivityRowsSkeleton />
      </>
    )
  return (
    <ReadProblem
      text={
        state.status === "offline"
          ? "Offline. What eido did is not kept on this device."
          : "Couldn't load what eido did."
      }
      onRetry={onRetry}
    />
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
  if (state.status !== "ready")
    return <ListNotReady state={state} onRetry={onRetry} />
  if (state.entries.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {view === "all" ? "Nothing yet." : "Nothing done yet."}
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
      <LoadMore
        more={state.more}
        hasNext={state.cursor !== null}
        onLoadMore={onLoadMore}
      />
    </>
  )
}

/** Lines of each kind a card shows before "more". */
const CARD_STOPS = 3
const CARD_DEEDS = 3
const CARD_OWN = 5

const NO_ENTRIES: readonly AuditEntry[] = []

const isFailed = ({ status }: { status: string }) =>
  status === "error" || status === "offline"

/** What stopped or waits, read together so that a gate that does not answer is said once. */
function useOpenEnds(onSettled: () => void) {
  const notRun = useNotRun(onSettled)
  const connectors = useRead(loadStandings)
  const waiting = useRead(loadWaiting)
  useWorkChanged(() => {
    notRun.refresh()
    waiting.refresh()
  })
  const parts = [
    {
      name: "what did not run",
      failed: notRun.lookup === "error",
      retry: notRun.checkAgain,
    },
    {
      name: "your connections",
      failed: isFailed(connectors.state),
      retry: connectors.retry,
    },
    {
      name: "what waits for you",
      failed: isFailed(waiting.state),
      retry: waiting.retry,
    },
  ].filter(({ failed }) => failed)
  return {
    notRun,
    stopped:
      connectors.state.status === "ready"
        ? stoppedConnections(
            connectors.state.connectors,
            connectors.state.problems
          )
        : [],
    waiting: waiting.state.status === "ready" ? waiting.state.count : 0,
    failed: parts.map(({ name }) => name),
    retry: () => parts.forEach((part) => part.retry()),
  }
}

/** What stopped or waits, each row opening where it is settled. */
function OpenEnds({
  ends,
  size,
  quiet,
}: {
  ends: ReturnType<typeof useOpenEnds>
  size: ThingSize
  /** The list below failed too, and its Retry reads these again as well. */
  quiet: boolean
}) {
  return (
    <>
      <ExecOutcomeSection
        state={ends.notRun}
        limit={size === "card" ? CARD_STOPS : undefined}
        startOpen={size === "full"}
        quiet
      />
      {ends.stopped.length + ends.waiting > 0 ? (
        <ThingRows>
          {ends.stopped.map(({ names, why, href }) => (
            <li key={names}>
              <OpenRow href={href} mark="stopped" title={names} detail={why} />
            </li>
          ))}
          {ends.waiting > 0 ? (
            <li>
              <OpenRow
                href={thingHref("waiting")}
                mark="waits"
                title={`${String(ends.waiting)} waiting for you`}
              />
            </li>
          ) : null}
        </ThingRows>
      ) : null}
      {ends.failed.length > 0 && !quiet ? (
        <ReadProblem
          text={`Couldn't load ${new Intl.ListFormat("en-US").format(ends.failed)}.`}
          onRetry={ends.retry}
        />
      ) : null}
    </>
  )
}

/** The latest things the owner did, and what went without asking behind one line. */
function LatestDeeds({
  entries,
  runs,
  hasMore,
  notRun,
  onUndoSettled,
}: {
  entries: readonly AuditEntry[]
  runs: readonly AuditRun[]
  /** The record goes on beyond these entries. */
  hasMore: boolean
  /** The changes shown above as not run. */
  notRun: readonly string[]
  onUndoSettled: () => void
}) {
  const [open, setOpen] = React.useState(false)
  const yours = latestDeeds(entries, "you", notRun)
  const own = activityLines(latestDeeds(entries, "auto", notRun), runs)
  const count = own.reduce((sum, { run }) => sum + (run?.of.changes ?? 1), 0)
  const shown = [
    ...yours.slice(0, CARD_DEEDS),
    ...(open ? own.slice(0, CARD_OWN).map(({ entry }) => entry) : []),
  ]
  const todos = useThingsTodos([
    ...shown,
    ...(open ? own.flatMap(({ run }) => run?.entries ?? []) : []),
  ])
  const oldest = entries.at(-1)
  const rows = (lines: readonly ActivityLine[]) => (
    <DeedLines lines={lines} todos={todos} onUndoSettled={onUndoSettled} />
  )
  return (
    <>
      {yours.length > 0 ? (
        <ThingRows aria-label="What you did">
          {rows(yours.slice(0, CARD_DEEDS).map((entry) => ({ entry })))}
        </ThingRows>
      ) : null}
      {own.length > 0 ? (
        <div className="flex flex-col divide-y">
          <FoldButton
            open={open}
            onToggle={() => setOpen(!open)}
            mark={<Beads count={count} />}
            title={`${String(count)} done without asking`}
            detail={
              hasMore && oldest !== undefined
                ? `Since ${dayTimeWithin(oldest.ts)}`
                : undefined
            }
          />
          {open ? (
            <ThingRows aria-label="Done without asking">
              {rows(own.slice(0, CARD_OWN))}
            </ThingRows>
          ) : null}
        </div>
      ) : null}
      {yours.length + own.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Nothing done yet.
        </p>
      ) : null}
      {entries.length > shown.length ? (
        <Link
          href={thingHref("done", {}, { full: true })}
          className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
        >
          Full record
        </Link>
      ) : null}
    </>
  )
}

/** Decoration: several done things behind one line. */
function Beads({ count }: { count: number }) {
  return (
    <span aria-hidden className="flex w-3 flex-col items-center gap-0.5">
      {Array.from({ length: Math.min(count, 4) }, (_, index) => (
        <span key={index} className="size-1.5 rounded-full bg-flow" />
      ))}
    </span>
  )
}

/** The short form: what stopped or waits, then the latest of what was done. */
function DoneSummary() {
  const list = useAuditList()
  const ends = useOpenEnds(list.settled)
  const { state } = list
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col divide-y not-has-[li,button,p:not(:empty)]:hidden">
        <OpenEnds ends={ends} size="card" quiet={isFailed(state)} />
      </div>
      {state.status === "ready" ? (
        <LatestDeeds
          entries={state.entries}
          runs={state.runs}
          hasMore={state.cursor !== null}
          notRun={ends.notRun.rows.map(({ id }) => id)}
          onUndoSettled={list.settled}
        />
      ) : (
        <ListNotReady
          state={state}
          onRetry={() => {
            list.retry()
            ends.retry()
          }}
        />
      )}
    </div>
  )
}

function ActivityList() {
  const chain = useChain()
  const list = useAuditList()
  const ends = useOpenEnds(list.settled)
  const reads = React.useId()
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col divide-y">
        <OpenEnds ends={ends} size="full" quiet={isFailed(list.state)} />
        <ChainBanner state={chain.state} onVerify={chain.verify} />
        <Field orientation="horizontal" className="min-h-14 justify-between">
          <FieldLabel htmlFor={reads} className="min-h-11 flex-1 items-center">
            Show what it read
          </FieldLabel>
          <Switch
            id={reads}
            checked={list.view === "all"}
            onCheckedChange={(on) => list.show(on ? "all" : "actions")}
          />
        </Field>
      </div>
      <ActivityBody
        state={list.state}
        view={list.view}
        onRetry={() => {
          list.retry()
          ends.retry()
        }}
        onLoadMore={() => {
          if (list.state.status === "ready") list.loadMore(list.state)
        }}
        onUndoSettled={list.settled}
      />
    </div>
  )
}

/** One run by itself, where an alert about many changes leads: Undo, Stop and all it changed. */
function ActivityRunAlone({ runId, size }: { runId: string; size: ThingSize }) {
  const load = React.useCallback(
    (signal: AbortSignal) => loadRun(runId, signal),
    [runId]
  )
  const { state, retry, refresh } = useRead(load)
  const changed = useWorkChanged(refresh)
  const settled = React.useCallback(() => {
    refresh()
    changed()
  }, [refresh, changed])
  const { entries, run } =
    state.status === "ready" ? state : { entries: NO_ENTRIES, run: undefined }
  const todos = useThingsTodos(entries)
  useThingTitle(
    run === undefined
      ? null
      : `${partyName(run.party)} made ${changesText(run.changes)}`
  )
  const shown = size === "card" ? entries.slice(0, CARD_OWN) : entries
  const hidden = entries.length - shown.length
  return (
    <div className="flex flex-col gap-4">
      {run === undefined ? null : (
        <div className="flex flex-col">
          <p className="text-sm text-muted-foreground">
            {`${kindsText(run.kinds)}, `}
            <time dateTime={run.to}>{formatDayTime(run.to)}</time>
          </p>
          <UndoRun
            run={run}
            entries={entries}
            todos={todos}
            onSettled={settled}
            onSignedOut={signedOut}
          />
        </div>
      )}
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading the changes…
          </p>
          <ActivityRowsSkeleton />
        </>
      ) : null}
      {state.status === "error" || state.status === "offline" ? (
        <ReadProblem text="Couldn't load these changes." onRetry={retry} />
      ) : null}
      {state.status === "ready" && entries.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Nothing was changed here.
        </p>
      ) : null}
      {shown.length > 0 ? (
        <ul className="flex flex-col divide-y">
          {shown.map((entry) => (
            <ActivityRow
              key={entry.seq}
              entry={entry}
              party={run?.party}
              todos={todos}
              onUndoSettled={settled}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-x-4">
        {hidden > 0 ? (
          <Link
            href={thingHref("done", { run: runId }, { full: true })}
            className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
          >
            {`${String(hidden)} more`}
          </Link>
        ) : null}
        <Link
          href={thingHref("done")}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
        >
          What eido did
        </Link>
      </div>
    </div>
  )
}

/**
 * What eido did: a short card, the whole record at full size, one change with every step, or the
 * run a change belongs to.
 */
function ActivityView({
  intentId,
  runId,
  size = "full",
}: {
  intentId?: string | undefined
  runId?: string | undefined
  size?: ThingSize
}) {
  if (intentId !== undefined && intentId !== "")
    return <ActivityHistory key={intentId} intentId={intentId} />
  if (runId !== undefined && runId !== "")
    return <ActivityRunAlone key={runId} runId={runId} size={size} />
  return size === "card" ? <DoneSummary /> : <ActivityList />
}

export { ActivityBody, ActivityView, ChainBanner }
export type { ChainState, ListState }
