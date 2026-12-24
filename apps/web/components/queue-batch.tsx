"use client"

import * as React from "react"
import { CircleCheck, CircleSlash } from "lucide-react"

import type {
  GateBatchDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import {
  AskedBy,
  Folds,
  NotShown,
  RoomProvider,
} from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
import { ApprovalBody, QueueFactsProvider } from "@/components/queue-bodies"
import { useOpenThing } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { OutcomeLine, RunningLine } from "@/components/trace-lines"
import {
  BATCH_MIN,
  prepareBatch,
  signBatch,
  tapBatch,
  batchStrength,
} from "@/lib/approval/batch"
import { formatDayTime } from "@/lib/activity"
import { TAP_EFFECT } from "@/lib/approval/sign"
import { whoAsked } from "@/lib/queue/acts"
import {
  UNCONFIRMED_TEXT,
  aloneText,
  apartText,
  batchable,
  canJoin,
  itemName,
  itemText,
  mostWith,
  refusalText,
  resultSummary,
  selectable,
  togetherBy,
} from "@/lib/queue/batch"
import { buildCard, type CardView } from "@/lib/queue/card"
import { NO_TODOS, settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { exact } from "@/lib/replies/plain"
import { describeKind, pendingLabel, type PendingIntent } from "@/lib/today"

/** One proposal as reviewed: the gate's prepared approval and the fields read from its payload. */
type Reviewed = { prepared: GatePrepareApproval; view: CardView }

/** Several share one button, so none of them opens full size on its own. */
const IN_BATCH = { whole: false }

type Phase =
  | { step: "selecting"; problem?: string }
  | { step: "preparing" }
  | { step: "reviewing"; items: Reviewed[]; cancelled?: boolean }
  | { step: "signing"; items: Reviewed[] }
  | {
      step: "done"
      /** What each was called when it was approved: the list lets go of them after. */
      names: ReadonlyMap<string, string>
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
  chosen: readonly PendingIntent[]
  onToggle: (id: string, checked: boolean) => void
}) {
  return (
    <ThingRows>
      {intents.map((intent) => {
        const checked = chosen.includes(intent)
        const joins = checked || canJoin(intent, chosen)
        const alone = togetherBy(intent) === undefined
        const { title, detail } = pendingLabel(intent, now, todos)
        return (
          <li key={intent.id}>
            <label className="block cursor-pointer has-disabled:cursor-default">
              <ThingRow
                mark={
                  <Checkbox
                    data-batch-item={intent.id}
                    checked={checked}
                    disabled={!joins}
                    onCheckedChange={(next) => onToggle(intent.id, next)}
                  />
                }
                title={<Exact>{title}</Exact>}
                detail={
                  <>
                    <span className="block">
                      <Exact>{detail}</Exact>
                    </span>
                    {alone || (!joins && chosen.length < mostWith(chosen)) ? (
                      <span className="block">
                        {alone ? aloneText(intent) : apartText(intent)}
                      </span>
                    ) : null}
                  </>
                }
              />
            </label>
          </li>
        )
      })}
    </ThingRows>
  )
}

function nameOf(
  items: readonly Reviewed[],
  todos: ThingsTodos,
  id?: string
): string | undefined {
  const item = items.find((i) => i.prepared.intentId === id)
  return item && exact(itemName(item.view, todos))
}

/** Every field of one proposal, as its own approval shows them. */
function ReviewedItem({
  item,
  intent,
  now,
  todos,
  position,
  count,
}: {
  item: Reviewed
  intent: PendingIntent | undefined
  now: Date
  todos: ThingsTodos
  position: number
  count: number
}) {
  const { prepared, view } = item
  const id = `batch-${prepared.intentId}`
  const settled = settledNote(
    view.todoId === undefined ? undefined : todos.get(view.todoId)
  )
  return (
    <li className="py-3">
      <article aria-labelledby={id} className="flex min-w-0 flex-col gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {position} of {count} · {view.heading}
          </p>
          <h3 id={id} className="text-base font-semibold break-words">
            <Exact>{view.title}</Exact>
          </h3>
        </div>
        {settled ? <p className="text-sm">{settled}</p> : null}
        <ApprovalBody intent={prepared} />
        <AskedBy
          summary={
            intent === undefined
              ? whoAsked(prepared)
              : `${whoAsked(prepared)}, ${formatDayTime(intent.createdAt, now)}`
          }
          of={prepared}
        />
      </article>
    </li>
  )
}

/**
 * Select, review, approve, results. Steps that take a tap are approved with one tap, and others
 * with one signature. The gate checks each again when the answer arrives; either all are approved
 * or none is.
 */
function QueueBatch({
  intents,
  now,
  todos = NO_TODOS,
  offline,
  onSettled,
  onClose,
  onUnauthenticated,
}: {
  intents: readonly PendingIntent[]
  now: Date
  /** What Things calls the to-dos proposals name by id. */
  todos?: ThingsTodos
  offline: boolean
  /** The gate answered: these no longer wait, or none is known to when it did not approve them. */
  onSettled: (approved: readonly string[]) => void
  /** Leaves batch mode; the queue is read again. */
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const [phase, setPhase] = React.useState<Phase>({ step: "selecting" })
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const controller = React.useRef<AbortController>(null)
  const openThing = useOpenThing()
  const facts = React.useMemo(() => ({ now, todos }), [now, todos])
  React.useEffect(() => () => controller.current?.abort(), [])

  // Queue order, and only proposals that are still waiting and may still go with others.
  const chosen = batchable(intents).filter((intent) => selected.has(intent.id))
  const chosenIds = chosen.map((intent) => intent.id)
  const eligibleCount = batchable(intents).length
  const most = mostWith(chosen)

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
    setSelected(new Set(selectable(intents, todos)))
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
      if (code === "lapsed") onSettled([])
      return setPhase({
        step: "selecting",
        problem:
          code === "payload_changed"
            ? `A payload hash does not match what the gate stored${which}. Nothing was signed.`
            : code === "network"
              ? "Couldn't reach the gate. Nothing was approved."
              : code === "lapsed"
                ? `A proposal lapsed${which}. Nothing was approved.`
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
    const prepared = items.map((item) => item.prepared)
    const strength = batchStrength(prepared)
    const outcome = await (strength === "tap"
      ? tapBatch(prepared)
      : signBatch(prepared))
    if (outcome.status === "approved")
      onSettled(outcome.result.items.map(({ intentId }) => intentId))
    if (outcome.status === "refused" || outcome.status === "unconfirmed")
      onSettled([])
    switch (outcome.status) {
      case "approved":
        return setPhase({
          step: "done",
          names: new Map(
            items.map(({ prepared: { intentId } }) => [
              intentId,
              nameOf(items, todos, intentId) ?? "",
            ])
          ),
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
            nameOf(items, todos, outcome.intentId),
            strength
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
        <OutcomeLine role="alert">{phase.message}</OutcomeLine>
        <Button variant="outline" className="min-h-11" onClick={onClose}>
          Back to the list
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
        <ThingRows>
          {phase.results.map(({ intentId, execution }) => (
            <li key={intentId} data-execution={execution ?? "approved"}>
              <ThingRow
                mark={
                  <Dot
                    mark={
                      execution === undefined || execution === "executed"
                        ? "so"
                        : execution === "running"
                          ? "past"
                          : "stopped"
                    }
                  />
                }
                title={<bdi>{phase.names.get(intentId)}</bdi>}
                detail={itemText(execution)}
              />
            </li>
          ))}
        </ThingRows>
        <div className="flex flex-wrap gap-2">
          <Button className="min-h-11" onClick={onClose}>
            Back to the list
          </Button>
          <Button
            variant="ghost"
            className="min-h-11 text-muted-foreground"
            onClick={() => openThing("done")}
          >
            What eido did
          </Button>
        </div>
      </section>
    )
  }

  if (phase.step === "reviewing" || phase.step === "signing") {
    const busy = phase.step === "signing"
    const count = phase.items.length
    const strength = batchStrength(phase.items.map((item) => item.prepared))
    return (
      <section aria-label="Batch approval" className="flex flex-col gap-3">
        <Folds>
          <QueueFactsProvider value={facts}>
            <RoomProvider value={IN_BATCH}>
              <ol className="flex flex-col divide-y">
                {phase.items.map((item, index) => (
                  <ReviewedItem
                    key={item.prepared.intentId}
                    item={item}
                    intent={intents.find(
                      ({ id }) => id === item.prepared.intentId
                    )}
                    now={now}
                    todos={todos}
                    position={index + 1}
                    count={count}
                  />
                ))}
              </ol>
            </RoomProvider>
          </QueueFactsProvider>
          {busy ? (
            <RunningLine
              label={
                strength === "tap" ? "Approving…" : "Waiting for your passkey"
              }
            />
          ) : null}
          {phase.step === "reviewing" && phase.cancelled ? (
            <OutcomeLine role="status" icon={<CircleSlash />}>
              Cancelled. Nothing was sent.
            </OutcomeLine>
          ) : null}
          <NotShown />
          {strength === "tap" ? (
            <p className="text-sm text-muted-foreground">{TAP_EFFECT}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <ConfirmButton
              strength={strength}
              action={`Approve ${String(count)}`}
              className="min-h-11 px-4"
              busy={busy}
              disabled={offline}
              onConfirm={() => approve(phase.items)}
            />
            <Button
              variant="outline"
              className="min-h-11 px-4"
              disabled={busy}
              onClick={() => setPhase({ step: "selecting" })}
            >
              Back
            </Button>
          </div>
        </Folds>
      </section>
    )
  }

  const preparing = phase.step === "preparing"
  return (
    <section aria-label="Batch approval" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <p role="status" className="text-sm text-muted-foreground">
          {chosenIds.length < BATCH_MIN
            ? `Choose ${String(BATCH_MIN)} or more`
            : `${String(chosenIds.length)} of ${String(eligibleCount)} selected`}
          {eligibleCount > most && chosenIds.length >= BATCH_MIN
            ? ` · ${String(most)} at a time`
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
      {preparing ? <RunningLine label="Reading them…" /> : null}
      {phase.step === "selecting" && phase.problem ? (
        <OutcomeLine role="alert">{phase.problem}</OutcomeLine>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11 px-4"
          disabled={preparing || offline || chosenIds.length < BATCH_MIN}
          onClick={() => void review()}
        >
          Review {chosenIds.length} selected
        </Button>
        <Button variant="outline" className="min-h-11 px-4" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  )
}

export { QueueBatch }
