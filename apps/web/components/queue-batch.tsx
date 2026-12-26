"use client"

import * as React from "react"
import { NEXT_FOCUS } from "@/hooks/use-kept-focus"
import { useSecondPressOver } from "@/hooks/use-second-press"
import { CircleSlash } from "lucide-react"

import type { GateBatchDecisionResult } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  BodyLoadedProvider,
  Folds,
  NotShown,
  SharedProvider,
  useBodiesLoaded,
} from "@/components/approval-parts"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { QueueFactsProvider } from "@/components/queue-bodies"
import {
  BATCH_FOCUS,
  BatchResults,
  readReviewed,
  ReviewedItem,
  Selection,
  type Reviewed,
} from "@/components/queue-batch-parts"
import { OutcomeLine, ProblemLine, RunningLine } from "@/components/trace-lines"
import {
  BATCH_MIN,
  batchStrength,
  prepareBatch,
  type BatchOutcome,
} from "@/lib/approval/batch"
import { prepareApproval, tapEffect } from "@/lib/approval/sign"
import { mayTakeFocus } from "@/lib/card-keys"
import {
  batchable,
  mostWith,
  refusalText,
  selectable,
  UNCONFIRMED_TEXT,
} from "@/lib/queue/batch"
import {
  approveTogether,
  findStop,
  prepareAgain,
  stopReason,
  stopText,
  type Stop,
  type StopReason,
  type Waiting,
} from "@/lib/queue/batch-stop"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { exactTitle } from "@/lib/replies/plain"
import { describeKind, pendingLabel, type PendingIntent } from "@/lib/today"

type Review = {
  items: Reviewed[]
  /** Names of what changed and was left out on the way here. */
  left: readonly string[]
  /** Something was sent for these before, so a passkey needs them prepared again. */
  again: boolean
  /** The one change that stopped the rest. */
  stop?: Stop
  /** Why nothing was approved, when no one change is at fault. */
  problem?: string
  cancelled?: boolean
  /** The change shown as it is now, after "Look at it". */
  changed?: string
}

type Phase =
  | { step: "selecting"; problem?: string }
  | { step: "preparing" }
  | ({ step: "reviewing" } & Review)
  | ({ step: "signing" } & Review)
  | {
      step: "done"
      items: Reviewed[]
      left: readonly string[]
      results: GateBatchDecisionResult["items"]
    }
  | { step: "stopped"; message: string }

const NO_CONNECTION = "No connection to your Mac. Nothing was approved."

/**
 * Select, review, approve, results. Changes that take a tap are approved with one tap, and others
 * with one signature. The gate checks each again when the answer arrives; either all are approved
 * or none is. One that changed meanwhile is named, and the rest can go without it.
 */
function QueueBatch({
  intents,
  now,
  todos = NO_TODOS,
  offline,
  passkey = true,
  onSettled,
  onWaiting,
  onClose,
  onUnauthenticated,
}: {
  intents: readonly PendingIntent[]
  now: Date
  /** What Things calls the to-dos that changes name by id. */
  todos?: ThingsTodos
  offline: boolean
  /** False when this device has no passkey: only what takes a tap can be chosen then. */
  passkey?: boolean
  /** The gate answered: these no longer wait, or none is known to when it did not approve them. */
  onSettled: (approved: readonly string[]) => void
  /** The list was read again, because something in it changed meanwhile. */
  onWaiting: (waiting: Waiting) => void
  /** Leaves batch mode; the queue is read again. */
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const [phase, setPhase] = React.useState<Phase>({ step: "selecting" })
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const root = React.useRef<HTMLElement>(null)
  const bodies = useBodiesLoaded()
  const controller = React.useRef<AbortController>(null)
  const facts = React.useMemo(() => ({ now, todos }), [now, todos])
  React.useEffect(() => () => controller.current?.abort(), [])

  // Each step puts the focus on what there is to read next.
  const focusOn =
    phase.step === "reviewing"
      ? [phase.stop?.id, phase.problem, phase.changed, phase.cancelled].join()
      : ""
  // Another set to approve stands there after Review, and once one of them stopped the rest. Senders
  // or a long text may come later than that, and are what the press is for.
  const pressable = useSecondPressOver(
    phase.step === "reviewing" &&
      phase.items.every(
        ({ prepared }) =>
          prepared.intentId === phase.stop?.id || bodies.isLoaded(prepared)
      )
      ? (phase.stop ?? phase.items)
      : null,
    true
  )
  const before = React.useRef(`${phase.step} ${focusOn}`)
  React.useEffect(() => {
    const at = `${phase.step} ${focusOn}`
    if (before.current === at) return
    before.current = at
    if (mayTakeFocus(root.current))
      root.current?.querySelector<HTMLElement>(`[${NEXT_FOCUS}]`)?.focus()
  }, [phase.step, focusOn])

  // Queue order, and only changes that are still waiting and may still go with others.
  const chosen = batchable(intents, passkey).filter((intent) =>
    selected.has(intent.id)
  )
  const chosenIds = chosen.map((intent) => intent.id)
  const eligibleCount = batchable(intents, passkey).length
  const most = mostWith(chosen)

  const choose = (ids: Iterable<string>) => {
    setPhase({ step: "selecting" })
    setSelected(new Set(ids))
  }
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(id)
    else next.delete(id)
    choose(next)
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
      const gone =
        code === "already_decided" || code === "not_found" || code === "lapsed"
      const intent = intents.find((i) => i.id === prepared.intentId)
      const name = intent
        ? exactTitle(pendingLabel(intent, now, todos).title)
        : "One"
      return setPhase({
        step: "selecting",
        problem:
          code === "network"
            ? NO_CONNECTION
            : code === "payload_changed"
              ? `${name} does not match what eido stored. Nothing was approved.`
              : gone
                ? stopText(name, "gone")
                : `${name} couldn't be loaded. Nothing was approved.`,
      })
    }
    const items: Reviewed[] = []
    for (const item of prepared.items) {
      const read = readReviewed(item, now, todos)
      if (read === undefined)
        return setPhase({
          step: "selecting",
          problem: `${describeKind(item.kind)} couldn't be read. Nothing was approved.`,
        })
      items.push(read)
    }
    setPhase({ step: "reviewing", items, left: [], again: false })
  }

  /** One change stopped the rest: finds out what became of it, and keeps all that was chosen. */
  const stopped = async (
    from: Review,
    id: string | undefined,
    why: StopReason
  ) => {
    const { stop, waiting } = await findStop(
      from.items.map(({ prepared }) => prepared.intentId),
      id,
      why
    )
    if (waiting !== undefined) {
      onWaiting(waiting)
      const look = stop?.look
      if (look !== undefined) setSelected((ids) => new Set(ids).add(look))
    }
    setPhase({
      step: "reviewing",
      items: from.items,
      left: from.left,
      again: true,
      ...(stop === undefined
        ? { problem: refusalText(undefined, "tap") }
        : { stop }),
    })
  }

  const approve = async ({ items, left, again }: Review) => {
    const from: Review = { items, left, again: true }
    setPhase({ step: "signing", ...from })
    let prepared = items.map((item) => item.prepared)
    if (again && batchStrength(prepared) === "passkey") {
      const next = await prepareAgain(prepared)
      if (!next.ok) {
        if (next.stoppedBy !== undefined)
          return stopped(from, next.stoppedBy, next.why)
        return next.code === "unauthenticated"
          ? onUnauthenticated()
          : setPhase({ step: "reviewing", ...from, problem: NO_CONNECTION })
      }
      prepared = next.items
    }
    // Not tied to the abort signal above: once sent, the reply is what says what happened.
    const outcome = await approveTogether(prepared)
    if (outcome.status === "approved")
      onSettled(outcome.result.items.map(({ intentId }) => intentId))
    if (outcome.status === "unconfirmed") onSettled([])
    return settle(from, outcome)
  }

  const settle = (from: Review, outcome: BatchOutcome) => {
    switch (outcome.status) {
      case "approved":
        return setPhase({
          step: "done",
          items: from.items,
          left: from.left,
          results: outcome.result.items,
        })
      case "cancelled":
        return setPhase({ step: "reviewing", ...from, cancelled: true })
      case "unauthenticated":
        return onUnauthenticated()
      case "payload_changed":
        return stopped(from, outcome.intentId, "changed")
      case "refused": {
        const why = stopReason(outcome.reason)
        if (why !== undefined) return stopped(from, outcome.intentId, why)
        onSettled([])
        return setPhase({
          step: "reviewing",
          ...from,
          problem: refusalText(
            outcome.reason,
            batchStrength(from.items.map(({ prepared }) => prepared))
          ),
        })
      }
      case "unconfirmed":
        return setPhase({ step: "stopped", message: UNCONFIRMED_TEXT })
    }
  }

  /** Shows the change that stopped the rest as it is now, in its place among them. */
  const look = async (from: Review, stop: Stop) => {
    const { id, look: at } = stop
    if (at === undefined) return
    setPhase({ ...from, step: "signing" })
    const result = await prepareApproval(at)
    if (!result.ok) {
      const { code } = result.error
      if (code === "unauthenticated") return onUnauthenticated()
      return setPhase({
        ...from,
        step: "reviewing",
        ...(code === "network"
          ? { problem: NO_CONNECTION, stop }
          : { stop: { id, why: "gone" } }),
      })
    }
    const read = readReviewed(result.value, now, todos)
    setPhase({
      step: "reviewing",
      left: from.left,
      again: true,
      ...(read === undefined
        ? { items: from.items, stop: { id, why: "alone" } }
        : {
            items: from.items.map((item) =>
              item.prepared.intentId === id ? read : item
            ),
            changed: at,
          }),
    })
  }

  if (phase.step === "stopped")
    return (
      <section
        ref={root}
        aria-label="Batch approval"
        className="flex flex-col items-start gap-3"
      >
        <div {...BATCH_FOCUS} className="outline-none">
          <ProblemLine>{phase.message}</ProblemLine>
        </div>
        <Button variant="outline" className="min-h-11" onClick={onClose}>
          Back to the list
        </Button>
      </section>
    )

  if (phase.step === "done")
    return (
      <BatchResults
        ref={root}
        items={phase.items}
        results={phase.results}
        left={phase.left}
        onClose={onClose}
        onUnauthenticated={onUnauthenticated}
      />
    )

  if (phase.step === "reviewing" || phase.step === "signing") {
    const { step, items, stop, problem, cancelled, changed } = phase
    const busy = step === "signing"
    const count = items.length
    const name =
      items.find(({ prepared }) => prepared.intentId === stop?.id)?.name ??
      "One"
    /** What the button approves: all of them, or the others when one stopped them. */
    const goes: Review =
      stop === undefined
        ? phase
        : {
            items: items.filter(
              ({ prepared }) => prepared.intentId !== stop.id
            ),
            left: stop.why === "gone" ? phase.left : [...phase.left, name],
            again: true,
          }
    const going = goes.items.length
    const strength = batchStrength(goes.items.map(({ prepared }) => prepared))
    const allLoaded = goes.items.every(({ prepared }) =>
      bodies.isLoaded(prepared)
    )
    const said = stop !== undefined || problem !== undefined || cancelled
    return (
      <section
        ref={root}
        aria-label="Batch approval"
        className="flex flex-col gap-3"
      >
        <Folds>
          <QueueFactsProvider value={facts}>
            <SharedProvider value={count > 1}>
              <BodyLoadedProvider value={bodies.report}>
                <ol
                  {...(said || changed !== undefined ? {} : BATCH_FOCUS)}
                  aria-label={`${String(count)} to look at`}
                  className="flex flex-col divide-y outline-none"
                >
                  {items.map((item, index) => (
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
                      changed={item.prepared.intentId === changed}
                    />
                  ))}
                </ol>
              </BodyLoadedProvider>
            </SharedProvider>
          </QueueFactsProvider>
          {busy ? (
            // The button says that it waits for the passkey; this is for a screen reader then.
            <div
              className={
                stop === undefined && strength === "passkey" ? "sr-only" : ""
              }
            >
              <RunningLine
                label={
                  // Only a look at the one that stopped them keeps saying so.
                  stop !== undefined
                    ? "Loading…"
                    : strength === "tap"
                      ? "Approving…"
                      : "Waiting for your passkey"
                }
              />
            </div>
          ) : null}
          <div
            {...(said ? BATCH_FOCUS : {})}
            className="outline-none empty:hidden"
          >
            {cancelled ? (
              <OutcomeLine icon={<CircleSlash />}>
                Cancelled. Nothing was approved.
              </OutcomeLine>
            ) : null}
            {stop === undefined ? null : (
              <ProblemLine>{stopText(name, stop.why)}</ProblemLine>
            )}
            {problem === undefined ? null : (
              <ProblemLine>{problem}</ProblemLine>
            )}
          </div>
          <NotShown />
          {going > 0 && strength === "tap" ? (
            <p className="text-sm text-muted-foreground">
              {tapEffect(goes.items.map(({ prepared }) => prepared.kind))}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {going === 0 ? null : (
              <ConfirmButton
                strength={strength}
                action={
                  stop === undefined
                    ? `Approve ${String(going)}`
                    : `Approve the other ${going === 1 ? "one" : String(going)}`
                }
                className="min-h-11 flex-1 basis-full px-4 @md:flex-none"
                busy={busy}
                disabled={offline || !pressable || !allLoaded}
                onConfirm={() => approve(goes)}
              />
            )}
            {stop?.look === undefined ? null : (
              <Button
                variant="outline"
                className="min-h-11 flex-1 px-4 @md:flex-none"
                disabled={busy || offline}
                onClick={() => void look(phase, stop)}
              >
                Look at it
              </Button>
            )}
            <Button
              variant="outline"
              className="min-h-11 flex-1 px-4 @md:flex-none"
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
    <section
      ref={root}
      aria-label="Batch approval"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <p
          {...BATCH_FOCUS}
          role="status"
          className="text-sm text-muted-foreground outline-none"
        >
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
            onClick={() => choose(selectable(intents, todos, passkey, chosen))}
          >
            Select all
          </Button>
          <Button
            variant="ghost"
            className="min-h-11"
            disabled={preparing || chosenIds.length === 0}
            onClick={() => choose([])}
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
        passkey={passkey}
        onToggle={toggle}
      />
      {preparing ? <RunningLine label="Loading…" /> : null}
      {phase.step === "selecting" && phase.problem ? (
        <ProblemLine>{phase.problem}</ProblemLine>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11 px-4"
          disabled={preparing || offline || chosenIds.length < BATCH_MIN}
          onClick={() => void review()}
        >
          {chosenIds.length < BATCH_MIN
            ? "Review"
            : `Review ${String(chosenIds.length)}`}
        </Button>
        <Button variant="outline" className="min-h-11 px-4" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  )
}

export { QueueBatch }
