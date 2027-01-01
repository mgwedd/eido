"use client"

import * as React from "react"
import { NEXT_FOCUS } from "@/hooks/use-kept-focus"
import { CircleCheck } from "lucide-react"

import type {
  GateBatchDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { ApprovalAbout, ApprovalNotes } from "@/components/approval-about"
import { AskedBy, WhyItWaits } from "@/components/approval-parts"
import { Exact, ExactTitle } from "@/components/exact"
import { FromRoutine } from "@/components/from-routine"
import { ApprovalBody } from "@/components/queue-bodies"
import { useOpenThing } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { OutcomeLine, ProblemLine } from "@/components/trace-lines"
import {
  UndoManyButton,
  UndoManyResult,
  useUndoMany,
} from "@/components/undo-many"
import { useSecondPressOver } from "@/hooks/use-second-press"
import { changesText } from "@/lib/activity-runs"
import { strengthOf } from "@/lib/approval/sign"
import { askedText, whoAsked } from "@/lib/queue/acts"
import {
  aloneText,
  apartText,
  canJoin,
  itemName,
  itemText,
  mostWith,
  resultSummary,
  togetherBy,
} from "@/lib/queue/batch"
import { buildCard, type CardView } from "@/lib/queue/card"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { exactTitle } from "@/lib/replies/plain"
import { pendingLabel, type PendingIntent } from "@/lib/today"

/** One change as reviewed: the gate's prepared approval and the fields read from its payload. */
export type Reviewed = {
  prepared: GatePrepareApproval
  view: CardView
  /** What it is called from here on: the list lets go of its to-do's name once it is decided. */
  name: string
}

/** Undefined for a payload this version cannot read. */
export function readReviewed(
  prepared: GatePrepareApproval,
  now: Date,
  todos: ThingsTodos
): Reviewed | undefined {
  const view = buildCard(prepared.kind, prepared.payload, now, prepared)
  return view && { prepared, view, name: exactTitle(itemName(view, todos)) }
}

/** On what takes the focus at each step, so that a press is never followed by nothing. */
export const BATCH_FOCUS = {
  [NEXT_FOCUS]: "",
  tabIndex: -1,
} as const

export function Selection({
  intents,
  now,
  todos,
  chosen,
  passkey,
  onToggle,
}: {
  intents: readonly PendingIntent[]
  now: Date
  todos: ThingsTodos
  chosen: readonly PendingIntent[]
  /** False where this device has no passkey, so only what takes a tap can be ticked. */
  passkey: boolean
  onToggle: (id: string, checked: boolean) => void
}) {
  return (
    <ThingRows>
      {intents.map((intent) => {
        const checked = chosen.includes(intent)
        const here = passkey || togetherBy(intent) !== "passkey"
        const joins = here && (checked || canJoin(intent, chosen))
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
                title={<ExactTitle>{title}</ExactTitle>}
                detail={
                  <>
                    <span className="block">
                      <Exact>{detail}</Exact>
                    </span>
                    {alone ||
                    !here ||
                    (!joins && chosen.length < mostWith(chosen)) ? (
                      <span className="block">
                        {alone
                          ? aloneText(intent)
                          : apartText(intent, chosen, passkey)}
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

/** Every field of one change, as its own approval shows them. */
export function ReviewedItem({
  item,
  intent,
  now,
  todos,
  position,
  count,
  changed,
}: {
  item: Reviewed
  intent: PendingIntent | undefined
  now: Date
  todos: ThingsTodos
  position: number
  count: number
  /** It is not what was on screen before: the owner asked to look at it again. */
  changed: boolean
}) {
  const { prepared, view } = item
  const id = React.useId()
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
          <h3
            id={id}
            {...(changed ? BATCH_FOCUS : {})}
            className="text-base font-semibold break-words outline-none"
          >
            <ExactTitle>{view.title}</ExactTitle>
          </h3>
        </div>
        {changed ? (
          <OutcomeLine>Changed. This is how it is now.</OutcomeLine>
        ) : null}
        {prepared.routine === undefined ? null : (
          <FromRoutine routine={prepared.routine} now={now} />
        )}
        {settled ? <p className="text-sm">{settled}</p> : null}
        <ApprovalBody intent={prepared} />
        <ApprovalAbout prepared={prepared} />
        <WhyItWaits of={prepared} />
        <ApprovalNotes prepared={prepared} />
        <AskedBy
          summary={
            intent === undefined
              ? whoAsked(prepared)
              : askedText({ ...prepared, createdAt: intent.createdAt }, now)
          }
          of={prepared}
        />
      </article>
    </li>
  )
}

type Results = GateBatchDecisionResult["items"]

/** What each came to, with one Undo for those that eido can take back. */
export function BatchResults({
  ref,
  items,
  results,
  left,
  onClose,
  onUnauthenticated,
}: {
  ref: React.Ref<HTMLElement>
  items: readonly Reviewed[]
  results: Results
  /** Names of what was left out because it changed. */
  left: readonly string[]
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const openThing = useOpenThing()
  const { busy, came, undo } = useUndoMany({
    onSettled: () => undefined,
    onSignedOut: onUnauthenticated,
  })
  // It comes up where the button that approved them was.
  const pressable = useSecondPressOver(results, true)
  const summary = resultSummary(results)
  const said = `${summary.text}${left.length === 0 ? "" : ` Still waiting: ${left.join(", ")}.`}`
  const item = (id: string) =>
    items.find(({ prepared }) => prepared.intentId === id)
  const undoable = results.flatMap(({ intentId, execution }) => {
    const step = item(intentId)
    const tapped = step !== undefined && strengthOf(step.prepared) === "tap"
    // What did not come back can be asked for again; anything else has its answer.
    const outcome =
      came === undefined || came === "unconfirmed"
        ? undefined
        : came.get(intentId)?.outcome
    return tapped &&
      execution === "executed" &&
      (outcome === undefined || outcome === "unavailable")
      ? [intentId]
      : []
  })
  return (
    <section
      ref={ref}
      aria-label="Batch approval"
      className="flex flex-col gap-3"
    >
      <div {...BATCH_FOCUS} className="outline-none">
        {summary.attention ? (
          <ProblemLine>{said}</ProblemLine>
        ) : (
          <OutcomeLine icon={<CircleCheck />}>{said}</OutcomeLine>
        )}
      </div>
      <ThingRows>
        {results.map(({ intentId, execution }) => (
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
              title={<bdi>{item(intentId)?.name}</bdi>}
              detail={itemText(execution, item(intentId)?.prepared.kind)}
            />
          </li>
        ))}
      </ThingRows>
      <div className="flex flex-wrap items-center gap-x-3 empty:hidden">
        {undoable.length > 0 || busy ? (
          <UndoManyButton
            count={undoable.length}
            of={results.length}
            label={`Undo ${changesText(undoable.length)}`}
            busy={busy}
            disabled={!pressable}
            onUndo={() => void undo(undoable)}
          />
        ) : null}
        <UndoManyResult came={came} nameOf={(id) => item(id)?.name} />
      </div>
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
