"use client"

import * as React from "react"
import Link from "next/link"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { formatTime, formatTimestamp, intentHref } from "@/lib/activity"
import { displayName } from "@/lib/connectors"
import {
  RETRY_FAILURE_TEXT,
  SENT_TEXT,
  loadNotRun,
  notRunCopy,
  requestRetry,
  type NotRun,
  type NotRunItem as GateNotRunItem,
  type RetryFailure,
} from "@/lib/exec-outcome"
import { describeKind } from "@/lib/today"

/** One approved write that did not run, as the section shows it: the gate's list item. */
type NotRunRow = GateNotRunItem

/** What the owner has done to one row since the page loaded. */
type RetryUi =
  | { phase: "retrying" }
  | { phase: "answered"; execution: NotRun }
  | { phase: "executed" }
  | { phase: "failed"; reason: RetryFailure }

type Lookup = "idle" | "checking" | "error"

function signedOut() {
  window.location.replace(
    expiredUnlockUrl(window.location.pathname + window.location.search)
  )
}

const shortId = (id: string) => id.slice(0, 8)

function NotRunItem({
  row,
  ui,
  onRetry,
}: {
  row: NotRunRow
  ui: RetryUi | undefined
  onRetry: (id: string) => void
}) {
  // A retry's answer is the gate's newest word on the intent, ahead of the list being re-read.
  const outcome = ui?.phase === "answered" ? ui.execution : row.outcome
  const retrying = ui?.phase === "retrying"
  // A retry's answer replaces the listed code, so its copy is the plain outcome's.
  const copy = notRunCopy(
    outcome,
    ui?.phase === "answered" ? undefined : row.code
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
      <p data-outcome-text>{copy.text}</p>
      {retrying ? (
        <p role="status" className="text-muted-foreground">
          Retrying…
        </p>
      ) : null}
      {ui?.phase === "answered" && ui.execution === "refused" ? (
        <p role="alert" className="text-destructive">
          Still refused: {row.code}
        </p>
      ) : null}
      {ui?.phase === "failed" ? (
        <p role="alert" className="text-destructive">
          {RETRY_FAILURE_TEXT[ui.reason]}
        </p>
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
 * The approved writes that did not run: refused (with Retry), failed and unknown (never Retry:
 * the request may have been sent, and the gate never runs it again). Nothing renders when there
 * are none and nothing is being checked.
 */
function NotRunSection({
  rows,
  lookup,
  retries,
  onRetry,
  onCheckAgain,
}: {
  rows: readonly NotRunRow[]
  lookup: Lookup
  retries: Readonly<Record<string, RetryUi>>
  onRetry: (id: string) => void
  onCheckAgain: () => void
}) {
  return (
    <>
      {rows.length > 0 ? (
        <section aria-labelledby="not-run-heading" className="flex flex-col">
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
                ui={retries[row.id]}
                onRetry={onRetry}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {lookup === "checking" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking which approved writes did not run…
        </p>
      ) : null}
      {lookup === "error" ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm">
            Could not check which approved writes did not run.
          </p>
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
 * Reads the gate's list of approved writes that did not run. After a retry answers, the list is read
 * again and `onSettled` re-reads the audit log, so both show what the retry did.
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

  React.useEffect(() => {
    const controller = new AbortController()
    void loadNotRun(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      if (next.status === "unauthenticated") return signedOut()
      if (next.status === "ready") {
        const keep = new Set(kept.current)
        setItems((current) => [
          ...next.items,
          ...current.filter(
            (row) =>
              keep.has(row.id) && !next.items.some((item) => item.id === row.id)
          ),
        ])
        setLoaded("ready")
      } else {
        // A failed read leaves the rows already shown; only a first read that fails shows the error.
        setLoaded((current) => (current === "ready" ? current : "error"))
      }
    })
    return () => controller.abort()
  }, [attempt])

  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])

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

  const rows = items.filter((item) => retries[item.id]?.phase !== "executed")
  const lookup: Lookup =
    loaded === "checking" ? "checking" : loaded === "error" ? "error" : "idle"

  return {
    rows,
    lookup,
    retries,
    notice,
    retry,
    checkAgain: () => {
      setLoaded("checking")
      reload()
    },
  }
}

/**
 * The "Did not run" section of `/activity`, plus the line that announces a retry that ran. The
 * notice's region stays mounted so the announcement is made even when the last row has left.
 */
function ExecOutcomeSection({ onSettled }: { onSettled: () => void }) {
  const state = useNotRun(onSettled)
  return (
    <>
      <p role="status" className="text-sm empty:hidden">
        {state.notice}
      </p>
      <NotRunSection
        rows={state.rows}
        lookup={state.lookup}
        retries={state.retries}
        onRetry={state.retry}
        onCheckAgain={state.checkAgain}
      />
    </>
  )
}

export { ExecOutcomeSection, NotRunSection }
export type { Lookup, NotRunRow, RetryUi }
