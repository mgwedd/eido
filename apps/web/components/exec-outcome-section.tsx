"use client"

import * as React from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import Link from "next/link"

import { LAPSE_REASONS, isLapseReason } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { AlteredApproval } from "@/components/altered-approval"
import { ReadProblem } from "@/components/day-section"
import { useRefreshQueueCount } from "@/components/queue-count"
import { ProposeAgain } from "@/components/queue-lapsed"
import { useOpenThing } from "@/components/things/context"
import { Exact } from "@/components/exact"
import { Dot, ThingRow } from "@/components/things/marks"
import { ProblemLine, RunningLine } from "@/components/trace-lines"
import { signedOut } from "@/hooks/use-read"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { formatDayTime, intentHref } from "@/lib/activity"
import { displayName } from "@/lib/connectors"
import {
  RETRY_FAILURE_TEXT,
  SETTLE_FAILURE_TEXT,
  isAltered,
  loadNotRun,
  requestResolve,
  requestRetry,
  settleResult,
  type NotRun,
  type NotRunItem as GateNotRunItem,
  type RetryFailure,
  type SettleFailure,
} from "@/lib/exec-outcome"
import { notRunCopy } from "@/lib/not-run-copy"
import { canProposeAgain } from "@/lib/queue/lapsed"
import { NO_TODOS, settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { thingHref } from "@/lib/things"
import { describeKind } from "@/lib/today"

/** One approved write that did not run, as the section shows it: the gate's list item. */
type NotRunRow = GateNotRunItem

/** What the owner has done to one row since the page loaded. */
type RetryUi =
  | { phase: "retrying" }
  | { phase: "answered"; execution: NotRun }
  | { phase: "executed" }
  | { phase: "failed"; reason: RetryFailure }
  | { phase: "settling" }
  | { phase: "settled" }
  | { phase: "unsettled"; reason: SettleFailure }

/** The last answer said aloud: the write a retry ran or started, or the words for a saved answer. */
type Notice = { ran: NotRunRow; running?: true } | { said: string }

type Lookup = "idle" | "checking" | "error"

/** Its own title, else what Things calls the to-do. */
function titleOf(row: NotRunRow, todos: ThingsTodos): string | undefined {
  const todo =
    row.thingsTodoId === undefined ? undefined : todos.get(row.thingsTodoId)
  return row.title ?? (todo?.title || undefined)
}

/**
 * What the write is about, and what became of its to-do in Things, which can be the answer to whether it happened.
 */
function nameOf(row: NotRunRow, todos: ThingsTodos): string | undefined {
  const todo =
    row.thingsTodoId === undefined ? undefined : todos.get(row.thingsTodoId)
  const parts = [titleOf(row, todos), settledNote(todo)]
  return parts.filter((part) => part !== undefined).join(" · ") || undefined
}

/**
 * One write that did not run. Closed it says which and how it ended; open, why, and what settles
 * it: Retry for a refused one, the owner's word for one whose outcome only they can check, and for
 * one that was altered after they approved it, both versions side by side.
 */
function NotRunItem({
  row,
  name,
  ui,
  startOpen,
  onRetry,
  onSettle,
  onChanged,
}: {
  row: NotRunRow
  /** What the item is called; undefined when nothing says. */
  name: string | undefined
  ui: RetryUi | undefined
  startOpen: boolean
  onRetry: (id: string) => void
  onSettle: (id: string, happened: boolean) => void
  /** It was settled here in another way, so the list has to be read again. */
  onChanged: () => void
}) {
  const [open, setOpen] = React.useState(startOpen)
  const panel = React.useId()
  const openThing = useOpenThing()
  const refreshCount = useRefreshQueueCount()
  // A retry's answer is the gate's newest word on the intent, ahead of the list being re-read.
  const outcome = ui?.phase === "answered" ? ui.execution : row.outcome
  const retrying = ui?.phase === "retrying"
  const settling = ui?.phase === "settling"
  // Until the list is read again, its code is about the attempt before a retry that ended otherwise.
  const known = outcome === row.outcome
  const copy = notRunCopy(
    known
      ? row
      : {
          kind: row.kind,
          party: row.party,
          connector: row.connector,
          outcome,
        }
  )
  const altered = known && isAltered(row)
  const what = describeKind(row.kind)
  const title = name ?? what
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <li data-outcome={outcome}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
        className="block w-full rounded-md text-left underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ThingRow
          mark={<Dot mark={copy.canSettle ? "waits" : "stopped"} />}
          title={<span data-name>{title}</span>}
          detail={
            <>
              <span
                className={copy.canSettle ? "text-wait" : "text-foreground"}
              >
                {copy.label}
              </span>
              {", "}
              <time dateTime={row.at}>{formatDayTime(row.at)}</time>
            </>
          }
        >
          <Chevron
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </ThingRow>
      </button>
      {open ? (
        <div id={panel} className="flex flex-col gap-3 pb-3 text-sm">
          {altered ? (
            <AlteredApproval intentId={row.id} onSettled={onChanged} />
          ) : (
            <>
              <p className="text-muted-foreground">
                {[
                  name === undefined ? undefined : what,
                  row.connector === undefined
                    ? undefined
                    : displayName(row.connector),
                ]
                  .filter((part) => part !== undefined)
                  .join(", ")}
              </p>
              <p data-outcome-text>{copy.text}</p>
            </>
          )}
          {retrying ? <RunningLine label="Retrying…" /> : null}
          {ui?.phase === "answered" && ui.execution === "refused" ? (
            <ProblemLine>Retried. It still did not run.</ProblemLine>
          ) : null}
          {settling ? <RunningLine label="Saving your answer…" /> : null}
          {ui?.phase === "unsettled" ? (
            <ProblemLine>{SETTLE_FAILURE_TEXT[ui.reason]}</ProblemLine>
          ) : null}
          {ui?.phase === "failed" ? (
            <ProblemLine>{RETRY_FAILURE_TEXT[ui.reason]}</ProblemLine>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {outcome === "refused" && !altered ? (
              <Button
                variant="outline"
                aria-label={`Retry: ${title}`}
                disabled={retrying}
                onClick={() => onRetry(row.id)}
                className="min-h-11"
              >
                Retry
              </Button>
            ) : null}
            {known &&
            isLapseReason(row.code) &&
            canProposeAgain(LAPSE_REASONS[row.code]) ? (
              <ProposeAgain
                intentId={row.id}
                title={title}
                onProposed={(intent) => {
                  refreshCount()
                  onChanged()
                  openThing("waiting", { intent })
                }}
              />
            ) : null}
            {copy.canSettle ? (
              <>
                <Button
                  variant="outline"
                  aria-label={`It happened: ${title}`}
                  disabled={settling}
                  onClick={() => onSettle(row.id, true)}
                  className="min-h-11"
                >
                  It happened
                </Button>
                <Button
                  variant="outline"
                  aria-label={`It didn't: ${title}`}
                  disabled={settling}
                  onClick={() => onSettle(row.id, false)}
                  className="min-h-11"
                >
                  It didn&apos;t
                </Button>
              </>
            ) : null}
            {copy.link === undefined || altered ? null : (
              <Link
                href={copy.link.href}
                className="inline-flex min-h-11 items-center underline underline-offset-4"
              >
                {copy.link.label}
              </Link>
            )}
            <Link
              href={intentHref(row.id)}
              aria-label={`See every step: ${title}`}
              className="inline-flex min-h-11 items-center underline underline-offset-4"
            >
              See every step
            </Link>
          </div>
        </div>
      ) : null}
    </li>
  )
}

/**
 * The approved writes that did not run: refused (with Retry), failed, and unknown (never Retry:
 * the request may have been sent, and the gate never runs it again; the owner says whether it
 * happened, which settles it). Nothing renders when there are none and nothing is being checked.
 */
function NotRunSection({
  rows,
  todos = NO_TODOS,
  lookup,
  retries,
  limit = Infinity,
  startOpen = false,
  onRetry,
  onSettle,
  onCheckAgain,
}: {
  rows: readonly NotRunRow[]
  /** What Things calls the to-dos the rows name by id. */
  todos?: ThingsTodos
  lookup: Lookup
  retries: Readonly<Record<string, RetryUi>>
  /** The most rows shown; the rest are at full size. */
  limit?: number
  /** Shows each row's reason and actions without a press. */
  startOpen?: boolean
  onRetry: (id: string) => void
  onSettle: (id: string, happened: boolean) => void
  onCheckAgain: () => void
}) {
  const hidden = Math.max(0, rows.length - limit)
  return (
    <>
      {rows.length > 0 ? (
        <ul
          aria-label={`Did not run, ${String(rows.length)}`}
          className="flex flex-col divide-y"
        >
          {rows.slice(0, limit).map((row) => (
            <NotRunItem
              key={row.id}
              row={row}
              name={nameOf(row, todos)}
              ui={retries[row.id]}
              startOpen={startOpen}
              onRetry={onRetry}
              onSettle={onSettle}
              onChanged={onCheckAgain}
            />
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <Link
          href={thingHref("done", {}, { full: true })}
          className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
        >
          {`${String(hidden)} more that did not run`}
        </Link>
      ) : null}
      {lookup === "checking" ? (
        <RunningLine label="Checking what did not run…" />
      ) : null}
      {lookup === "error" ? (
        <ReadProblem
          text="Couldn't check what did not run."
          onRetry={onCheckAgain}
        />
      ) : null}
    </>
  )
}

/**
 * Reads the gate's list of approved writes that did not run. After a retry or the owner's answer, the
 * list is read again and `onSettled` re-reads the audit log, so both show what it did.
 */
function useNotRun(onSettled: () => void) {
  const [items, setItems] = React.useState<NotRunRow[]>([])
  const [loaded, setLoaded] = React.useState<"checking" | "ready" | "error">(
    "checking"
  )
  const [attempt, setAttempt] = React.useState(0)
  const [retries, setRetries] = React.useState<Record<string, RetryUi>>({})
  const [notice, setNotice] = React.useState<Notice | null>(null)
  // A row the gate said is no longer waiting stays, with that word, though the list drops it.
  const kept = React.useRef(new Set<string>())
  const inFlight = React.useRef(new Set<string>())

  const show = React.useCallback((next: readonly NotRunRow[]) => {
    const keep = new Set(kept.current)
    setItems((current) => [
      ...next,
      ...current.filter(
        (row) => keep.has(row.id) && !next.some((item) => item.id === row.id)
      ),
    ])
    setLoaded("ready")
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadNotRun(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      if (next.status === "ready") {
        show(next.items)
      } else {
        // A failed read leaves the rows already shown; only a first read that fails shows the error.
        setLoaded((current) => (current === "ready" ? current : "error"))
      }
    })
    return () => controller.abort()
  }, [attempt, show])

  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(reload)

  const retry = React.useCallback(
    (id: string) => {
      const row = items.find((item) => item.id === id)
      if (row === undefined || inFlight.current.has(id)) return
      inFlight.current.add(id)
      setNotice(null)
      setRetries((current) => ({ ...current, [id]: { phase: "retrying" } }))
      void requestRetry(id).then((outcome) => {
        inFlight.current.delete(id)
        if (outcome.status === "unauthenticated") return signedOut()
        if (outcome.status === "failed") {
          setRetries((current) => ({
            ...current,
            [id]: { phase: "failed", reason: outcome.reason },
          }))
          if (outcome.reason === "not_retryable") {
            kept.current.add(id)
            reload()
            onSettled()
          }
          return
        }
        if (outcome.execution === "executed") {
          setRetries((current) => ({ ...current, [id]: { phase: "executed" } }))
          setNotice({ ran: row })
        } else if (outcome.execution === "running") {
          setRetries((current) => ({ ...current, [id]: { phase: "executed" } }))
          setNotice({ ran: row, running: true })
        } else {
          const execution = outcome.execution
          setRetries((current) => ({
            ...current,
            [id]: { phase: "answered", execution },
          }))
        }
        reload()
        onSettled()
      })
    },
    [items, onSettled, reload]
  )

  const settle = React.useCallback(
    (id: string, happened: boolean) => {
      if (inFlight.current.has(id)) return
      inFlight.current.add(id)
      setNotice(null)
      setRetries((current) => ({ ...current, [id]: { phase: "settling" } }))
      void (async () => {
        const outcome = await requestResolve(id, happened)
        if (outcome.status === "unauthenticated") return signedOut()
        // The list says whether an answer whose reply was lost was recorded.
        const list = await loadNotRun(new AbortController().signal)
        inFlight.current.delete(id)
        if (list.status === "unauthenticated") return signedOut()
        const listed =
          list.status === "ready"
            ? list.items.some((item) => item.id === id)
            : null
        const result = settleResult(outcome.status, happened, listed)
        if (list.status === "ready") show(list.items)
        if (result.settled) {
          setRetries((current) => ({ ...current, [id]: { phase: "settled" } }))
          setNotice({ said: result.notice })
          onSettled()
        } else {
          setRetries((current) => ({
            ...current,
            [id]: { phase: "unsettled", reason: result.reason },
          }))
        }
      })()
    },
    [onSettled, show]
  )

  const rows = items.filter((item) => {
    const phase = retries[item.id]?.phase
    return phase !== "executed" && phase !== "settled"
  })
  const lookup: Lookup =
    loaded === "checking" ? "checking" : loaded === "error" ? "error" : "idle"

  return {
    rows,
    lookup,
    retries,
    notice,
    retry,
    settle,
    /** Reads the list again, behind the rows shown. */
    refresh: reload,
    checkAgain: () => {
      setLoaded((current) => (current === "error" ? "checking" : current))
      reload()
      onSettled()
    },
  }
}

type NotRunState = ReturnType<typeof useNotRun>

/**
 * What did not run, plus the line that announces a retry that ran or a saved answer. That line's
 * region stays mounted, so the announcement is made even when the last row has left.
 */
function ExecOutcomeSection({
  state,
  intentId,
  limit,
  startOpen,
  quiet = false,
}: {
  /** From `useNotRun`. */
  state: NotRunState
  /** Only this one, when a single change is shown. */
  intentId?: string
  limit?: number
  startOpen?: boolean
  /** The caller says that the list is being read or could not be. */
  quiet?: boolean
}) {
  const rows = state.rows.filter(
    (row) => intentId === undefined || row.id === intentId
  )
  const { notice } = state
  const ran = notice !== null && "ran" in notice ? notice.ran : null
  const running = notice !== null && "running" in notice
  const todos = useThingsTodos(ran === null ? rows : [...rows, ran])
  return (
    <>
      <p role="status" className="text-sm empty:hidden">
        {ran === null ? null : (
          <>
            <Exact>{titleOf(ran, todos) ?? describeKind(ran.kind)}</Exact>{" "}
            {running ? "is running now." : "went through."}
          </>
        )}
        {notice !== null && "said" in notice ? notice.said : null}
      </p>
      <NotRunSection
        rows={rows}
        todos={todos}
        lookup={quiet ? "idle" : state.lookup}
        retries={state.retries}
        limit={limit}
        startOpen={startOpen}
        onRetry={state.retry}
        onSettle={state.settle}
        onCheckAgain={state.checkAgain}
      />
    </>
  )
}

export { ExecOutcomeSection, NotRunSection, useNotRun }
export type { Lookup, NotRunRow, RetryUi }
