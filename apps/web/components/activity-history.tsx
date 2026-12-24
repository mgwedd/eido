"use client"

import * as React from "react"
import Link from "next/link"

import { isLapseReason } from "@eido/schemas"
import { ReadProblem } from "@/components/day-section"
import { DeedRow } from "@/components/deed-row"
import {
  ExecOutcomeSection,
  useNotRun,
} from "@/components/exec-outcome-section"
import { HistoryRowsSkeleton } from "@/components/skeletons"
import { useThingTitle } from "@/components/things/context"
import { Dot, ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import { useRead } from "@/hooks/use-read"
import { useThingsTodos } from "@/hooks/use-things-todos"
import {
  entryName,
  entryTitle,
  formatTimestamp,
  intentIdOf,
  latestDeeds,
  loadAudit,
  loadHistory,
  type AuditEntry,
  type HistoryEntry,
  type HistoryLoad,
} from "@/lib/activity"
import { lapseStepText } from "@/lib/queue/lapsed"
import { thingHref } from "@/lib/things"

type HistoryState =
  { status: "loading" } | Exclude<HistoryLoad, { status: "unauthenticated" }>

const STEP: Readonly<Record<HistoryEntry["to"], { text: string; mark: Mark }>> =
  {
    proposed: { text: "Asked for", mark: "so" },
    pending: { text: "Waited for you", mark: "so" },
    approved: { text: "Approved", mark: "so" },
    rejected: { text: "Turned down", mark: "past" },
    executed: { text: "Done", mark: "so" },
    failed: { text: "Did not go through", mark: "stopped" },
  }

/** Nobody turned it down: its time was up. */
const LAPSED = { text: "Lapsed", mark: "past" } as const

/** Who took a step, in words; the gate's own name for them stays in the record. */
const BY: Readonly<Record<HistoryEntry["actor"], string>> = {
  "data-plane": "eido",
  policy: "your rules",
  approver: "you",
  owner: "you",
  executor: "eido's gate",
  system: "eido's gate",
  gate: "eido's gate",
}

/** What a code in a change's history means; any other reason is already words. */
const REASONS: Readonly<Record<string, string>> = {
  closed: "Your access rules no longer let this be done",
  asks_now: "Your access rules now ask you first",
  needs_passkey: "It takes your passkey",
}

function StepRow({ entry, last }: { entry: HistoryEntry; last: boolean }) {
  const { text, mark } =
    entry.to === "rejected" && isLapseReason(entry.reason)
      ? LAPSED
      : STEP[entry.to]
  return (
    <li>
      <ThingRow
        mark={<Dot mark={last && entry.to === "pending" ? "waits" : mark} />}
        title={last && entry.to === "pending" ? "Waits for you" : text}
        detail={
          <>
            {`By ${BY[entry.actor]}, `}
            <time dateTime={entry.at}>{formatTimestamp(entry.at)}</time>
            {entry.reason
              ? `. ${lapseStepText(entry.reason) ?? REASONS[entry.reason] ?? `Reason: ${entry.reason}`}`
              : ""}
          </>
        }
      />
    </li>
  )
}

function HistoryBody({
  state,
  onRetry,
}: {
  state: HistoryState
  onRetry: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading every step…
        </p>
        <HistoryRowsSkeleton />
      </>
    )
  if (state.status === "error" || state.status === "offline")
    return (
      <ReadProblem
        text={
          state.status === "offline"
            ? "Offline. The steps are not kept on this device."
            : "Couldn't load the steps."
        }
        onRetry={onRetry}
      />
    )
  if (state.entries.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        No steps recorded.
      </p>
    )
  return (
    <>
      <p role="status" className="sr-only">
        {state.entries.length === 1
          ? "1 step"
          : `${String(state.entries.length)} steps`}
      </p>
      <ol
        aria-label="Every step, oldest first"
        className="flex flex-col divide-y"
      >
        {state.entries.map((entry, index) => (
          <StepRow
            key={`${entry.at}-${String(index)}`}
            entry={entry}
            last={index === state.entries.length - 1}
          />
        ))}
      </ol>
    </>
  )
}

const loadRecent = (signal: AbortSignal) =>
  loadAudit(signal, { view: "actions" })
const NONE: AuditEntry[] = []

/** One change: what it was, what can still be done about it, and every step it took. */
function ActivityHistory({ intentId }: { intentId: string }) {
  const load = React.useCallback(
    (signal: AbortSignal) => loadHistory(intentId, signal),
    [intentId]
  )
  const history = useRead(load)
  // The record names the change and says whether it can be undone; its steps do not.
  const recent = useRead(loadRecent)
  const own =
    recent.state.status === "ready"
      ? recent.state.entries.filter((entry) => intentIdOf(entry) === intentId)
      : NONE
  const { refresh: readSteps } = history
  const { refresh: readRecord } = recent
  const settled = React.useCallback(() => {
    readSteps()
    readRecord()
  }, [readSteps, readRecord])
  const notRun = useNotRun(settled)
  const deed = (["you", "auto", "gate"] as const).flatMap((actor) =>
    latestDeeds(
      own,
      actor,
      notRun.rows.map(({ id }) => id)
    )
  )[0]
  const todos = useThingsTodos(own)
  const named = own.find((entry) => entryName(entry, todos) !== undefined)
  useThingTitle(
    (named === undefined ? undefined : entryName(named, todos)) ??
      (deed === undefined ? null : entryTitle(deed))
  )
  return (
    <div className="flex flex-col gap-4">
      <ExecOutcomeSection
        state={notRun}
        intentId={intentId}
        startOpen
        quiet={notRun.lookup === "checking"}
      />
      {deed === undefined ? null : (
        <ThingRows>
          <DeedRow entry={deed} todos={todos} onUndoSettled={settled} />
        </ThingRows>
      )}
      <HistoryBody state={history.state} onRetry={history.retry} />
      <p className="font-mono text-xs break-all text-muted-foreground">
        {intentId}
      </p>
      <Link
        href={thingHref("done")}
        className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
      >
        What eido did
      </Link>
    </div>
  )
}

export { ActivityHistory, HistoryBody }
export type { HistoryState }
