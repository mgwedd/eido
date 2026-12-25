"use client"

import Link from "next/link"
import * as React from "react"
import { CircleCheck } from "lucide-react"

import type {
  GateBatchDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Checkbox } from "@eido/ui/components/checkbox"
import { Item, ItemContent, ItemTitle } from "@eido/ui/components/item"
import {
  ModelNote,
  PayloadFields,
  PayloadHash,
} from "@/components/approval-parts"
import { OutcomeLine } from "@/components/trace-lines"
import {
  UndoManyButton,
  UndoManyResult,
  useUndoMany,
} from "@/components/undo-many"
import { changesText } from "@/lib/activity-runs"
import { strengthOf } from "@/lib/approval/sign"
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
import type { CardView } from "@/lib/queue/card"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"
import { pendingLabel, type PendingIntent } from "@/lib/today"

/** One change as reviewed: the gate's prepared approval and the fields read from its payload. */
export type Reviewed = { prepared: GatePrepareApproval; view: CardView }

/** Where the focus goes on each step, so that a press is never followed by nothing. */
export const BATCH_FOCUS = "batch-focus"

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
    <ul className="flex flex-col gap-2">
      {intents.map((intent) => {
        const checked = chosen.includes(intent)
        const here = passkey || togetherBy(intent) !== "passkey"
        const joins = here && (checked || canJoin(intent, chosen))
        const alone = togetherBy(intent) === undefined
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
                disabled={!joins}
                onCheckedChange={(next) => onToggle(intent.id, next)}
              />
              <ItemContent className="min-w-0">
                <ItemTitle className="line-clamp-none break-words">
                  {title}
                </ItemTitle>
                <span className="text-xs text-muted-foreground">{detail}</span>
                {alone ||
                !here ||
                (!joins && chosen.length < mostWith(chosen)) ? (
                  <span className="text-xs text-muted-foreground">
                    {alone ? aloneText(intent) : apartText(intent, passkey)}
                  </span>
                ) : null}
              </ItemContent>
            </Item>
          </li>
        )
      })}
    </ul>
  )
}

export function reviewedName(
  items: readonly Reviewed[],
  todos: ThingsTodos,
  id?: string
): string | undefined {
  const item = items.find((i) => i.prepared.intentId === id)
  return item && itemName(item.view, todos)
}

/** Every field of one change, as its own approval card shows them. */
export function ReviewedItem({
  item,
  todos,
  position,
  count,
  changed,
}: {
  item: Reviewed
  todos: ThingsTodos
  position: number
  count: number
  /** It is not what was on screen before: the owner asked to look at it again. */
  changed: boolean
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
          <h3
            id={id}
            tabIndex={-1}
            data-batch-changed={changed || undefined}
            className="text-base font-semibold break-words outline-none"
          >
            {view.title}
          </h3>
          {changed ? (
            <OutcomeLine role="status">
              Changed. This is how it is now.
            </OutcomeLine>
          ) : null}
          {settled ? <p className="text-sm">{settled}</p> : null}
          <PayloadFields fields={view.fields} todos={todos} />
          {prepared.rationale ? (
            <ModelNote
              id={`${id}-note`}
              note={prepared.rationale}
              from={prepared.rationaleFrom}
            />
          ) : null}
          <PayloadHash hash={prepared.payloadHash} />
        </Item>
      </article>
    </li>
  )
}

type Results = GateBatchDecisionResult["items"]

/** What each came to, with one Undo for those that eido can take back. */
export function BatchResults({
  items,
  results,
  left,
  todos,
  onClose,
  onUnauthenticated,
}: {
  items: readonly Reviewed[]
  results: Results
  /** Names of what was left out because it changed. */
  left: readonly string[]
  todos: ThingsTodos
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const { busy, came, undo } = useUndoMany({
    onSettled: () => undefined,
    onSignedOut: onUnauthenticated,
  })
  const summary = resultSummary(results)
  const undoable = results.flatMap(({ intentId, execution }) => {
    const step = items.find(({ prepared }) => prepared.intentId === intentId)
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
  const name = (id: string) => reviewedName(items, todos, id)
  return (
    <section aria-label="Batch approval" className="flex flex-col gap-3">
      <div id={BATCH_FOCUS} tabIndex={-1} className="outline-none">
        <OutcomeLine
          role={summary.attention ? "alert" : "status"}
          icon={summary.attention ? undefined : <CircleCheck />}
        >
          {summary.text}
          {left.length === 0 ? "" : ` Still in the Queue: ${left.join(", ")}.`}
        </OutcomeLine>
      </div>
      <ul className="flex flex-col gap-2">
        {results.map((result) => (
          <li
            key={result.intentId}
            data-execution={result.execution ?? "approved"}
            className="flex flex-col gap-1 rounded-lg border p-3 text-sm"
          >
            <span className="font-medium break-words">
              {name(result.intentId)}
            </span>
            <span>{itemText(result.execution)}</span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-x-3 empty:hidden">
        {undoable.length > 0 || busy ? (
          <UndoManyButton
            count={undoable.length}
            of={results.length}
            label={`Undo ${changesText(undoable.length)}`}
            busy={busy}
            onUndo={() => void undo(undoable)}
          />
        ) : null}
        <UndoManyResult came={came} nameOf={name} />
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Button className="min-h-11" onClick={onClose}>
          Back to Queue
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
