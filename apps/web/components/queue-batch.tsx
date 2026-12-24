"use client"

import Link from "next/link"
import * as React from "react"
import { CircleCheck, CircleSlash } from "lucide-react"

import type {
  GateBatchDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { Item, ItemContent, ItemTitle } from "@eido/ui/components/item"
import { ModelNote, PayloadFields } from "@/components/approval-parts"
import { SortApprovalBody } from "@/components/inbox/sort-approval-body"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import {
  BATCH_MAX,
  BATCH_MIN,
  prepareBatch,
  signBatch,
} from "@/lib/approval/batch"
import { shortHash } from "@/lib/approval/challenge"
import {
  APART_TEXT,
  UNCONFIRMED_TEXT,
  aloneText,
  batchable,
  itemName,
  itemText,
  refusalText,
  resultSummary,
  selectable,
} from "@/lib/queue/batch"
import { buildCard, type CardView } from "@/lib/queue/card"
import { NO_TODOS, settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { describeKind, pendingLabel, type PendingIntent } from "@/lib/today"

/** One proposal as reviewed: the gate's prepared approval and the fields read from its payload. */
type Reviewed = { prepared: GatePrepareApproval; view: CardView }

type Phase =
  | { step: "selecting"; problem?: string }
  | { step: "preparing" }
  | { step: "reviewing"; items: Reviewed[]; cancelled?: boolean }
  | { step: "signing"; items: Reviewed[] }
  | {
      step: "done"
      items: Reviewed[]
      results: GateBatchDecisionResult["items"]
    }
  | { step: "stopped"; message: string }

function Selection({
  intents,
  now,
  todos,
  chosen,
  onToggle,
}: {
  intents: readonly PendingIntent[]
  now: Date
  todos: ThingsTodos
  chosen: ReadonlySet<string>
  onToggle: (id: string, checked: boolean) => void
}) {
  const together = new Set(batchable(intents, chosen).map(({ id }) => id))
  return (
    <ul className="flex flex-col gap-2">
      {intents.map((intent) => {
        const eligible = intent.batchEligible === true
        const fits = together.has(intent.id)
        const checked = chosen.has(intent.id)
        const { title, detail } = pendingLabel(intent, now, todos)
        return (
          <li key={intent.id}>
            <Item
              variant="outline"
              size="sm"
              className="min-h-11 flex-nowrap"
              render={<label />}
            >
              <Checkbox
                data-batch-item={intent.id}
                checked={checked}
                disabled={!fits || (!checked && chosen.size >= BATCH_MAX)}
                onCheckedChange={(next) => onToggle(intent.id, next)}
              />
              <ItemContent className="min-w-0">
                <ItemTitle className="line-clamp-none break-words">
                  {title}
                </ItemTitle>
                <span className="text-xs text-muted-foreground">{detail}</span>
                {fits ? null : (
                  <span className="text-xs text-muted-foreground">
                    {eligible ? APART_TEXT : aloneText(intent)}
                  </span>
                )}
              </ItemContent>
            </Item>
          </li>
        )
      })}
    </ul>
  )
}

function nameOf(
  items: readonly Reviewed[],
  todos: ThingsTodos,
  id?: string
): string | undefined {
  const item = items.find((i) => i.prepared.intentId === id)
  return item && itemName(item.view, todos)
}

/** Every field of one proposal, as its own approval card shows them. */
function ReviewedItem({
  item,
  todos,
  position,
  count,
  onSortShown,
}: {
  item: Reviewed
  todos: ThingsTodos
  position: number
  count: number
  onSortShown: (intentId: string, shown: boolean) => void
}) {
  const { prepared, view } = item
  const id = `batch-${prepared.intentId}`
  const settled = settledNote(
    view.todoId === undefined ? undefined : todos.get(view.todoId)
  )
  return (
    <li>
      <article aria-labelledby={id}>
        <Item
          variant="outline"
          className="flex-col flex-nowrap items-stretch gap-3 bg-card"
        >
          <p className="text-sm text-muted-foreground">
            {position} of {count} · {view.heading}
          </p>
          <h3 id={id} className="text-base font-semibold break-words">
            {view.title}
          </h3>
          {settled ? <p className="text-sm">{settled}</p> : null}
          {prepared.kind === "email.sort" ? (
            <SortApprovalBody intent={prepared} onShown={onSortShown} />
          ) : (
            <PayloadFields fields={view.fields} todos={todos} />
          )}
          {prepared.rationale ? (
            <ModelNote
              id={`${id}-note`}
              note={prepared.rationale}
              from={prepared.rationaleFrom}
            />
          ) : null}
          <p className="text-xs text-muted-foreground">
            Payload hash · <code>{shortHash(prepared.payloadHash)}</code>
          </p>
        </Item>
      </article>
    </li>
  )
}

/**
 * Select, review, sign, results. The gate decides which proposals may be batched and checks each
 * one again when the signature arrives; either all are approved or none is.
 */
function QueueBatch({
  intents,
  now,
  todos = NO_TODOS,
  offline,
  onClose,
  onUnauthenticated,
}: {
  intents: readonly PendingIntent[]
  now: Date
  /** What Things calls the to-dos proposals name by id. */
  todos?: ThingsTodos
  offline: boolean
  /** Leaves batch mode; the queue is read again. */
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const [phase, setPhase] = React.useState<Phase>({ step: "selecting" })
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  /** The email.sort proposals whose senders are on screen: only then can they be approved. */
  const [sortsShown, setSortsShown] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const showSort = React.useCallback((intentId: string, shown: boolean) => {
    setSortsShown((current) => {
      const next = new Set(current)
      if (shown) next.add(intentId)
      else next.delete(intentId)
      return next
    })
  }, [])
  const controller = React.useRef<AbortController>(null)
  React.useEffect(() => () => controller.current?.abort(), [])

  // Queue order, and only proposals that are still waiting and still eligible.
  const together = batchable(intents, selected)
  const chosenIds = together.filter((i) => selected.has(i.id)).map((i) => i.id)
  const chosen = new Set(chosenIds)
  const eligibleCount = together.length

  const toggle = (id: string, checked: boolean) => {
    setPhase({ step: "selecting" })
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const selectAll = () => {
    setPhase({ step: "selecting" })
    setSelected(new Set(selectable(intents, todos, BATCH_MAX, chosen)))
  }
  const selectNone = () => {
    setPhase({ step: "selecting" })
    setSelected(new Set())
  }

  const review = async () => {
    controller.current = new AbortController()
    const { signal } = controller.current
    setPhase({ step: "preparing" })
    const prepared = await prepareBatch(chosenIds, signal)
    if (signal.aborted) return
    if (!prepared.ok) {
      const { code } = prepared.error
      if (code === "unauthenticated") return onUnauthenticated()
      const kind = intents.find((i) => i.id === prepared.intentId)?.kind
      const which = kind ? ` (${describeKind(kind)})` : ""
      return setPhase({
        step: "selecting",
        problem:
          code === "payload_changed"
            ? `A payload hash does not match what the gate stored${which}. Nothing was signed.`
            : code === "network"
              ? "Couldn't reach the gate. Nothing was approved."
              : `A proposal could not be loaded${which}. Nothing was approved.`,
      })
    }
    const items: Reviewed[] = []
    for (const item of prepared.items) {
      const view = buildCard(item.kind, item.payload, now)
      if (view === undefined)
        return setPhase({
          step: "selecting",
          problem: `A payload could not be read (${describeKind(item.kind)}). Nothing was approved.`,
        })
      items.push({ prepared: item, view })
    }
    setPhase({ step: "reviewing", items })
  }

  const approve = async (items: Reviewed[]) => {
    setPhase({ step: "signing", items })
    // Not tied to the abort signal above: once sent, the reply is what says what happened.
    const outcome = await signBatch(items.map((item) => item.prepared))
    switch (outcome.status) {
      case "approved":
        return setPhase({
          step: "done",
          items,
          results: outcome.result.items,
        })
      case "cancelled":
        return setPhase({ step: "reviewing", items, cancelled: true })
      case "unauthenticated":
        return onUnauthenticated()
      case "payload_changed":
        return setPhase({
          step: "stopped",
          message: `A payload hash does not match what the gate stored (${nameOf(items, todos, outcome.intentId)}). Nothing was signed.`,
        })
      case "refused":
        return setPhase({
          step: "stopped",
          message: refusalText(
            outcome.reason,
            nameOf(items, todos, outcome.intentId)
          ),
        })
      case "unconfirmed":
        return setPhase({ step: "stopped", message: UNCONFIRMED_TEXT })
    }
  }

  if (phase.step === "stopped")
    return (
      <section
        aria-label="Batch approval"
        className="flex flex-col items-start gap-3"
      >
        <Alert variant="destructive">
          <AlertDescription>{phase.message}</AlertDescription>
        </Alert>
        <Button variant="outline" className="min-h-11" onClick={onClose}>
          Back to queue
        </Button>
      </section>
    )

  if (phase.step === "done") {
    const summary = resultSummary(phase.results)
    return (
      <section aria-label="Batch approval" className="flex flex-col gap-3">
        <OutcomeLine
          role={summary.attention ? "alert" : "status"}
          icon={summary.attention ? undefined : <CircleCheck />}
        >
          {summary.text}
        </OutcomeLine>
        <ul className="flex flex-col gap-2">
          {phase.results.map((result) => (
            <li
              key={result.intentId}
              data-execution={result.execution ?? "approved"}
              className="flex flex-col gap-1 rounded-lg border p-3 text-sm"
            >
              <span className="font-medium break-words">
                {nameOf(phase.items, todos, result.intentId)}
              </span>
              <span>
                {itemText(
                  result.execution,
                  phase.items.find(
                    ({ prepared }) => prepared.intentId === result.intentId
                  )?.prepared.kind
                )}
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-4">
          <Button className="min-h-11" onClick={onClose}>
            Back to queue
          </Button>
          <Link
            href="/activity"
            className="inline-flex min-h-11 items-center text-sm underline underline-offset-2"
          >
            Activity
          </Link>
        </div>
      </section>
    )
  }

  if (phase.step === "reviewing" || phase.step === "signing") {
    const busy = phase.step === "signing"
    const count = phase.items.length
    const allShown = phase.items.every(
      ({ prepared }) =>
        prepared.kind !== "email.sort" || sortsShown.has(prepared.intentId)
    )
    return (
      <section aria-label="Batch approval" className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">Review {count} proposals</h2>
        <ol className="flex flex-col gap-3">
          {phase.items.map((item, index) => (
            <ReviewedItem
              key={item.prepared.intentId}
              item={item}
              todos={todos}
              position={index + 1}
              count={count}
              onSortShown={showSort}
            />
          ))}
        </ol>
        {busy ? <RunningLine label="Waiting for your passkey" /> : null}
        {phase.step === "reviewing" && phase.cancelled ? (
          <OutcomeLine role="status" icon={<CircleSlash />}>
            Signing cancelled · nothing was sent
          </OutcomeLine>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            size="lg"
            className="min-h-11"
            disabled={busy}
            onClick={() => setPhase({ step: "selecting" })}
          >
            Back
          </Button>
          <Button
            size="lg"
            className="min-h-11 max-md:min-h-[60px] max-md:min-w-32 max-md:flex-1"
            disabled={busy || offline || !allShown}
            onClick={() => void approve(phase.items)}
          >
            Approve {count} with passkey
          </Button>
        </div>
      </section>
    )
  }

  const preparing = phase.step === "preparing"
  return (
    <section aria-label="Batch approval" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <p role="status" className="text-sm text-muted-foreground">
          {chosenIds.length < BATCH_MIN
            ? `Choose ${String(BATCH_MIN)} to ${String(BATCH_MAX)}`
            : `${String(chosenIds.length)} of ${String(eligibleCount)} selected`}
          {eligibleCount > BATCH_MAX && chosenIds.length >= BATCH_MIN
            ? ` · ${String(BATCH_MAX)} at a time`
            : ""}
        </p>
        <div className="flex gap-1">
          <Button
            variant="ghost"
            className="min-h-11"
            disabled={preparing}
            onClick={selectAll}
          >
            Select all
          </Button>
          <Button
            variant="ghost"
            className="min-h-11"
            disabled={preparing || chosenIds.length === 0}
            onClick={selectNone}
          >
            Select none
          </Button>
        </div>
      </div>
      <Selection
        intents={intents}
        now={now}
        todos={todos}
        chosen={chosen}
        onToggle={toggle}
      />
      {preparing ? <RunningLine label="Loading the payloads…" /> : null}
      {phase.step === "selecting" && phase.problem ? (
        <OutcomeLine role="alert">{phase.problem}</OutcomeLine>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" className="min-h-11" onClick={onClose}>
          Cancel
        </Button>
        <Button
          className="min-h-11 flex-1"
          disabled={preparing || offline || chosenIds.length < BATCH_MIN}
          onClick={() => void review()}
        >
          Review {chosenIds.length} selected
        </Button>
      </div>
    </section>
  )
}

export { QueueBatch }
