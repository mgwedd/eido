"use client"

import * as React from "react"
import Link from "next/link"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { formatTime, formatTimestamp, intentHref } from "@/lib/activity"
import { displayName } from "@/lib/connectors"
import {
  NOT_RUN_ANCHOR,
  RETRY_FAILURE_TEXT,
  RUNNING_TEXT,
  SENT_TEXT,
  SETTLE_FAILURE_TEXT,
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
import { NO_TODOS, settledNote, type ThingsTodos } from "@/lib/queue/todos"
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

type Lookup = "idle" | "checking" | "error"

function signedOut() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

/**
 * What the write is about: its own title, else what Things calls the to-do, and what became of that
 * to-do in Things, which can be the answer to whether it happened.
 */
function nameOf(row: NotRunRow, todos: ThingsTodos): string | undefined {
  const todo =
    row.thingsTodoId === undefined ? undefined : todos.get(row.thingsTodoId)
  const parts = [row.title ?? (todo?.title || undefined), settledNote(todo)]
  return parts.filter((part) => part !== undefined).join(" · ") || undefined
}

const shortId = (id: string) => id.slice(0, 8)

function NotRunItem({
  row,
  name,
  ui,
  onRetry,
  onSettle,
}: {
  row: NotRunRow
  /** What the item is called; undefined when nothing says. */
  name: string | undefined
  ui: RetryUi | undefined
  onRetry: (id: string) => void
  onSettle: (id: string, happened: boolean) => void
}) {
  // A retry's answer is the gate's newest word on the intent, ahead of the list being re-read.
  const outcome = ui?.phase === "answered" ? ui.execution : row.outcome
  const retrying = ui?.phase === "retrying"
  const settling = ui?.phase === "settling"
  // Until the list is read again, its code is about the attempt before a retry that ended otherwise.
  const copy = notRunCopy(
    outcome === row.outcome
      ? row
      : { kind: row.kind, connector: row.connector, outcome }
  )
  const short = shortId(row.id)
  return (
    <li
      data-outcome={outcome}
      className="flex flex-col gap-2 border-b px-1 py-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge variant={outcome === "unknown" ? "outline" : "destructive"}>
          {copy.label}
        </Badge>
        <span data-kind>{describeKind(row.kind)}</span>
        {row.connector === undefined ? null : (
          <span data-connector className="text-muted-foreground">
            {displayName(row.connector)}
          </span>
        )}
        <span className="font-mono">#{short}</span>
        <time
          dateTime={row.at}
          title={formatTimestamp(row.at)}
          className="font-mono text-xs text-muted-foreground tabular-nums"
        >
          {formatTime(row.at)}
        </time>
      </div>
      {name === undefined ? null : (
        <p data-name className="font-medium break-words">
          {name}
        </p>
      )}
      <p data-outcome-text>{copy.text}</p>
      {retrying ? <RunningLine label="Retrying…" /> : null}
      {ui?.phase === "answered" && ui.execution === "refused" ? (
        <OutcomeLine role="alert">Retried. It still did not run.</OutcomeLine>
      ) : null}
      {settling ? <RunningLine label="Saving your answer…" /> : null}
      {ui?.phase === "unsettled" ? (
        <OutcomeLine role="alert">{SETTLE_FAILURE_TEXT[ui.reason]}</OutcomeLine>
      ) : null}
      {ui?.phase === "failed" ? (
        <OutcomeLine role="alert">{RETRY_FAILURE_TEXT[ui.reason]}</OutcomeLine>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {outcome === "refused" ? (
          <Button
            variant="outline"
            aria-label={`Retry #${short}`}
            disabled={retrying}
            onClick={() => onRetry(row.id)}
            className="min-h-11 md:min-h-8"
          >
            Retry
          </Button>
        ) : null}
        {copy.canSettle ? (
          <>
            <Button
              variant="outline"
              aria-label={`It happened, #${short}`}
              disabled={settling}
              onClick={() => onSettle(row.id, true)}
              className="min-h-11 md:min-h-8"
            >
              It happened
            </Button>
            <Button
              variant="outline"
              aria-label={`It didn't, #${short}`}
              disabled={settling}
              onClick={() => onSettle(row.id, false)}
              className="min-h-11 md:min-h-8"
            >
              It didn&apos;t
            </Button>
          </>
        ) : null}
        {copy.link === undefined ? null : (
          <Link
            href={copy.link.href}
            className="inline-flex min-h-11 items-center underline underline-offset-2 md:min-h-8"
          >
            {copy.link.label}
          </Link>
        )}
        <Link
          href={intentHref(row.id)}
          aria-label={`History of #${short}`}
          className="inline-flex min-h-11 items-center underline underline-offset-2 md:min-h-8"
        >
          History
        </Link>
      </div>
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
  onRetry,
  onSettle,
  onCheckAgain,
}: {
  rows: readonly NotRunRow[]
  /** What Things calls the to-dos the rows name by id. */
  todos?: ThingsTodos
  lookup: Lookup
  retries: Readonly<Record<string, RetryUi>>
  onRetry: (id: string) => void
  onSettle: (id: string, happened: boolean) => void
  onCheckAgain: () => void
}) {
  return (
    <>
      {rows.length > 0 ? (
        <section
          id={NOT_RUN_ANCHOR}
          aria-labelledby="not-run-heading"
          className="flex flex-col"
        >
          <h2
            id="not-run-heading"
            className="px-1 py-2 text-xs font-medium text-muted-foreground"
          >
            Did not run · {rows.length}
          </h2>
          <ul>
            {rows.map((row) => (
              <NotRunItem
                key={row.id}
                row={row}
                name={nameOf(row, todos)}
                ui={retries[row.id]}
                onRetry={onRetry}
                onSettle={onSettle}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {lookup === "checking" ? (
        <RunningLine label="Checking which approved writes did not run…" />
      ) : null}
      {lookup === "error" ? (
        <div className="flex flex-col items-start gap-2">
          <OutcomeLine role="alert">
            Could not check which approved writes did not run.
          </OutcomeLine>
          <Button
            variant="outline"
            onClick={onCheckAgain}
            className="min-h-11 md:min-h-8"
          >
            Check again
          </Button>
        </div>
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
  const [notice, setNotice] = React.useState<string | null>(null)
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
      if (inFlight.current.has(id)) return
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
          setNotice(SENT_TEXT)
        } else if (outcome.execution === "running") {
          setRetries((current) => ({ ...current, [id]: { phase: "executed" } }))
          setNotice(RUNNING_TEXT)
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
    [onSettled, reload]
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
          setNotice(result.notice)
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
    checkAgain: () => {
      setLoaded("checking")
      reload()
    },
  }
}

/**
 * The "Did not run" section of `/activity`, plus the line that announces a retry that ran or a saved
 * answer. The
 * notice's region stays mounted so the announcement is made even when the last row has left.
 */
function ExecOutcomeSection({ onSettled }: { onSettled: () => void }) {
  const state = useNotRun(onSettled)
  const todos = useThingsTodos(state.rows)
  // The rows arrive after the page, so the browser found nothing to scroll to when Today's link
  // opened it.
  const listed = state.rows.length > 0
  React.useEffect(() => {
    if (listed && window.location.hash === `#${NOT_RUN_ANCHOR}`)
      document.getElementById(NOT_RUN_ANCHOR)?.scrollIntoView?.()
  }, [listed])
  return (
    <>
      <p role="status" className="text-sm empty:hidden">
        {state.notice}
      </p>
      <NotRunSection
        rows={state.rows}
        todos={todos}
        lookup={state.lookup}
        retries={state.retries}
        onRetry={state.retry}
        onSettle={state.settle}
        onCheckAgain={state.checkAgain}
      />
    </>
  )
}

export { ExecOutcomeSection, NotRunSection }
export type { Lookup, NotRunRow, RetryUi }
