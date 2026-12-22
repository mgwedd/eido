"use client"

import Link from "next/link"
import * as React from "react"

import type {
  GateBatchDecisionResult,
  GatePrepareApproval,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Checkbox } from "@eido/ui/components/checkbox"
import {
  BATCH_MAX,
  BATCH_MIN,
  prepareBatch,
  signBatch,
} from "@/lib/approval/batch"
import { shortHash } from "@/lib/approval/challenge"
import {
  UNCONFIRMED_TEXT,
  itemName,
  itemText,
  refusalText,
  resultSummary,
} from "@/lib/queue/batch"
import { buildCard, type CardView } from "@/lib/queue/card"
import { formatWaiting } from "@/lib/relative-time"
import { describeKind, type PendingIntent } from "@/lib/today"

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
  chosen,
  onToggle,
}: {
  intents: readonly PendingIntent[]
  now: Date
  chosen: ReadonlySet<string>
  onToggle: (id: string, checked: boolean) => void
}) {
  return (
    <ul className="flex flex-col gap-2">
      {intents.map((intent) => {
        const eligible = intent.batchEligible === true
        const checked = chosen.has(intent.id)
        return (
          <li key={intent.id}>
            <label className="flex min-h-11 items-center gap-3 rounded-lg border p-3">
              <Checkbox
                data-batch-item={intent.id}
                checked={checked}
                disabled={!eligible || (!checked && chosen.size >= BATCH_MAX)}
                onCheckedChange={(next) => onToggle(intent.id, next)}
              />
              <span className="flex flex-col">
                <span className="text-sm font-medium">
                  {describeKind(intent.kind)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {formatWaiting(intent.createdAt, now)}
                  {eligible ? "" : " · one at a time"}
                </span>
              </span>
            </label>
          </li>
        )
      })}
    </ul>
  )
}

function nameOf(items: readonly Reviewed[], id?: string): string | undefined {
  const item = items.find((i) => i.prepared.intentId === id)
  return item && itemName(item.view)
}

/** Every field of one proposal, as its own approval card shows them. */
function ReviewedItem({
  item,
  position,
  count,
}: {
  item: Reviewed
  position: number
  count: number
}) {
  const { prepared, view } = item
  const id = `batch-${prepared.intentId}`
  return (
    <li>
      <article aria-labelledby={id}>
        <Card>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              {position} of {count} · {view.heading}
            </p>
            <h3 id={id} className="text-base font-semibold break-words">
              {view.title}
            </h3>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              {view.fields.map((field) => (
                <React.Fragment key={field.label}>
                  <dt className="text-muted-foreground">{field.label}</dt>
                  <dd
                    className={
                      field.block
                        ? "rounded-lg border p-3 break-words whitespace-pre-wrap"
                        : "break-words"
                    }
                  >
                    {field.value}
                  </dd>
                </React.Fragment>
              ))}
            </dl>
            {prepared.rationale ? (
              <div className="flex flex-col gap-1 border-t border-dashed pt-3">
                <p className="text-xs text-muted-foreground">
                  Model&apos;s note · not part of the action
                </p>
                <p className="text-sm break-words whitespace-pre-wrap">
                  {prepared.rationale}
                </p>
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Payload hash · <code>{shortHash(prepared.payloadHash)}</code>
            </p>
          </CardContent>
        </Card>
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
  offline,
  onClose,
  onUnauthenticated,
}: {
  intents: readonly PendingIntent[]
  now: Date
  offline: boolean
  /** Leaves batch mode; the queue is read again. */
  onClose: () => void
  onUnauthenticated: () => void
}) {
  const [phase, setPhase] = React.useState<Phase>({ step: "selecting" })
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const controller = React.useRef<AbortController>(null)
  React.useEffect(() => () => controller.current?.abort(), [])

  // Queue order, and only proposals that are still waiting and still eligible.
  const chosenIds = intents
    .filter((i) => i.batchEligible === true && selected.has(i.id))
    .map((i) => i.id)
  const chosen = new Set(chosenIds)

  const toggle = (id: string, checked: boolean) => {
    setPhase({ step: "selecting" })
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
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
      const view = buildCard(item.kind, item.payload)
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
          message: `A payload hash does not match what the gate stored (${nameOf(items, outcome.intentId)}). Nothing was signed.`,
        })
      case "refused":
        return setPhase({
          step: "stopped",
          message: refusalText(outcome.reason, nameOf(items, outcome.intentId)),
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
        <p
          role={summary.attention ? "alert" : "status"}
          className="text-sm font-medium"
        >
          {summary.text}
        </p>
        <ul className="flex flex-col gap-2">
          {phase.results.map((result) => (
            <li
              key={result.intentId}
              data-execution={result.execution ?? "approved"}
              className="flex flex-col gap-1 rounded-lg border p-3 text-sm"
            >
              <span className="font-medium break-words">
                {nameOf(phase.items, result.intentId)}
              </span>
              <span>{itemText(result.execution)}</span>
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
    return (
      <section aria-label="Batch approval" className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">Review {count} proposals</h2>
        <ol className="flex flex-col gap-3">
          {phase.items.map((item, index) => (
            <ReviewedItem
              key={item.prepared.intentId}
              item={item}
              position={index + 1}
              count={count}
            />
          ))}
        </ol>
        {busy ? (
          <p role="status" className="text-sm">
            Waiting for your passkey
          </p>
        ) : null}
        {phase.step === "reviewing" && phase.cancelled ? (
          <p role="status" className="text-sm">
            Signing cancelled · nothing was sent
          </p>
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
            disabled={busy || offline}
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
      <p role="status" className="text-sm text-muted-foreground">
        Choose {BATCH_MIN} to {BATCH_MAX}
      </p>
      <Selection
        intents={intents}
        now={now}
        chosen={chosen}
        onToggle={toggle}
      />
      {preparing ? (
        <p role="status" className="text-sm">
          Loading the payloads…
        </p>
      ) : null}
      {phase.step === "selecting" && phase.problem ? (
        <p role="alert" className="text-sm">
          {phase.problem}
        </p>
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
