"use client"

import * as React from "react"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  formatTime,
  formatTimestamp,
  intentHref,
  loadHistory,
  type AuditEntry,
} from "@/lib/activity"
import {
  OUTCOME_LABEL,
  OUTCOME_TEXT,
  RETRY_FAILURE_TEXT,
  SENT_TEXT,
  currentState,
  notRunCandidates,
  notRunOutcome,
  requestRetry,
  type NotRun,
  type RetryFailure,
} from "@/lib/exec-outcome"

/** One approved write that did not run, as the section shows it. */
type NotRunRow = { id: string; outcome: NotRun; code: string; ts: string }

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
  // A retry's answer is the gate's newest word on the intent, ahead of the audit rows still loading.
  const outcome = ui?.phase === "answered" ? ui.execution : row.outcome
  const retrying = ui?.phase === "retrying"
  const short = shortId(row.id)
  return (
    <li
      data-outcome={outcome}
      className="flex flex-col gap-2 border-b px-1 py-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge variant={outcome === "unknown" ? "outline" : "destructive"}>
          {OUTCOME_LABEL[outcome]}
        </Badge>
        <span className="font-mono">#{short}</span>
        <time
          dateTime={row.ts}
          title={formatTimestamp(row.ts)}
          className="font-mono text-xs text-muted-foreground tabular-nums"
        >
          {formatTime(row.ts)}
        </time>
      </div>
      <p data-outcome-text>{OUTCOME_TEXT[outcome]}</p>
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
        <a
          href={intentHref(row.id)}
          aria-label={`History of #${short}`}
          className="inline-flex min-h-11 items-center underline underline-offset-2 md:min-h-8"
        >
          History
        </a>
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
 * Derives the section from the loaded audit rows. Each intent whose newest execution row is not a
 * success has its history read once, for its current state: only an `approved` or `failed` intent
 * is an approved write that did not run. `onSettled` re-reads the audit log after a retry answers.
 */
function useNotRun(entries: readonly AuditEntry[], onSettled: () => void) {
  const [known, setKnown] = React.useState<Readonly<Record<string, string>>>({})
  const [lookupFailed, setLookupFailed] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const [retries, setRetries] = React.useState<Record<string, RetryUi>>({})
  const [notice, setNotice] = React.useState<string | null>(null)
  const inFlight = React.useRef(new Set<string>())

  const candidates = React.useMemo(() => notRunCandidates(entries), [entries])
  const missing = React.useMemo(
    () =>
      candidates.map(({ id }) => id).filter((id) => known[id] === undefined),
    [candidates, known]
  )

  React.useEffect(() => {
    if (missing.length === 0) return
    const controller = new AbortController()
    void Promise.all(
      missing.map(
        async (id) => [id, await loadHistory(id, controller.signal)] as const
      )
    ).then((results) => {
      if (controller.signal.aborted) return
      const found: Record<string, string> = {}
      let failed = false
      for (const [id, result] of results) {
        if (result.status === "unauthenticated") return signedOut()
        if (result.status === "ready")
          found[id] = currentState(result.entries) ?? "none"
        else failed = true
      }
      // Only a change to `known` re-runs this, so a lookup that keeps failing does not loop.
      if (Object.keys(found).length > 0)
        setKnown((current) => ({ ...current, ...found }))
      setLookupFailed(failed)
    })
    return () => controller.abort()
  }, [missing, attempt])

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
          if (outcome.reason === "not_retryable") onSettled()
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
        onSettled()
      })
    },
    [onSettled]
  )

  const rows: NotRunRow[] = []
  for (const candidate of candidates) {
    if (retries[candidate.id]?.phase === "executed") continue
    const outcome = notRunOutcome(candidate, known[candidate.id])
    if (outcome !== null)
      rows.push({
        id: candidate.id,
        outcome,
        code: candidate.code,
        ts: candidate.ts,
      })
  }
  const lookup: Lookup =
    missing.length === 0 ? "idle" : lookupFailed ? "error" : "checking"

  return {
    rows,
    lookup,
    retries,
    notice,
    retry,
    checkAgain: () => {
      setLookupFailed(false)
      setAttempt((n) => n + 1)
    },
  }
}

/**
 * The "Did not run" section of `/activity`, plus the line that announces a retry that ran. The
 * notice's region stays mounted so the announcement is made even when the last row has left.
 */
function ExecOutcomeSection({
  entries,
  onSettled,
}: {
  entries: readonly AuditEntry[]
  onSettled: () => void
}) {
  const state = useNotRun(entries, onSettled)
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
