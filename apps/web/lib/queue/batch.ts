// The words and rules of the Queue page's batch approval, apart from the component.
import type { GateBatchDecisionResult, Intent } from "@eido/schemas"
import type { BatchReason } from "@/lib/approval/batch"
import { OUTCOME_TEXT } from "@/lib/exec-outcome"
import type { CardView } from "@/lib/queue/card"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"
import type { PendingIntent } from "@/lib/today"

/** The proposals the gate says may be approved together, in queue order. */
export function batchEligible(
  intents: readonly PendingIntent[]
): PendingIntent[] {
  return intents.filter((intent) => intent.batchEligible === true)
}

/** Clearing an inbox goes with clearing another one and with nothing else, as the gate has it. */
const goTogether = (a: PendingIntent, b: PendingIntent): boolean =>
  (a.kind === "email.sort") === (b.kind === "email.sort")

/** The eligible proposals that can go with what is chosen; all of them while nothing is. */
export function batchable(
  intents: readonly PendingIntent[],
  chosen: ReadonlySet<string>
): PendingIntent[] {
  const eligible = batchEligible(intents)
  const first = eligible.find(({ id }) => chosen.has(id))
  return first === undefined
    ? eligible
    : eligible.filter((intent) => goTogether(first, intent))
}

/**
 * What "Select all" ticks: every proposal that may be approved together with what is chosen, or
 * with the first one, oldest first, up to `max`.
 * One whose to-do is already done or cancelled in Things is left for the owner to look at.
 */
export function selectable(
  intents: readonly PendingIntent[],
  todos: ThingsTodos,
  max: number,
  chosen: ReadonlySet<string> = new Set()
): string[] {
  const [first] = batchable(intents, chosen)
  if (first === undefined) return []
  return batchable(intents, new Set([first.id]))
    .filter(
      ({ thingsTodoId }) =>
        thingsTodoId === undefined ||
        settledNote(todos.get(thingsTodoId)) === undefined
    )
    .slice(0, max)
    .map(({ id }) => id)
}

const OTHER_PERSON = "goes to another person"
const INVITATION = "sends an invitation"
const MAILBOX = "changes your mailbox"
const FILES = "changes your files"

/** Why each kind the gate never batches is on its own. */
const ALONE: Readonly<Partial<Record<Intent["kind"], string>>> = {
  "email.send": OTHER_PERSON,
  "email.reply": OTHER_PERSON,
  "email.forward": OTHER_PERSON,
  "messages.send": OTHER_PERSON,
  "calendar.create": INVITATION,
  "calendar.edit": INVITATION,
  "calendar.delete": INVITATION,
  "email.draft": MAILBOX,
  "email.label": MAILBOX,
  "email.archive": MAILBOX,
  "email.markRead": MAILBOX,
  "email.trash": MAILBOX,
  "email.untrash": MAILBOX,
  "email.sort": MAILBOX,
  "file.create": FILES,
  "file.rename": FILES,
  "file.move": FILES,
  "file.delete": FILES,
  "confirm.field": "needs you to check a value",
}

const REASONS: Readonly<Record<string, string | undefined>> = ALONE

/** Why an eligible proposal cannot join what is chosen. */
export const APART_TEXT = "Not with the ones you chose"

/** "One at a time: goes to another person". The gate decides; this only says why. */
export function aloneText(intent: PendingIntent): string {
  const why =
    intent.injection === undefined
      ? REASONS[intent.kind]
      : "contains flagged text"
  return why === undefined ? "One at a time" : `One at a time: ${why}`
}

/**
 * What a result or a refusal calls a proposal: its own title, so two of one kind can be told
 * apart, else what Things calls the to-do, else the card's heading line.
 */
export function itemName(view: CardView, todos: ThingsTodos): string {
  const todo =
    view.todoId === undefined ? undefined : todos.get(view.todoId)?.title
  return (
    view.fields.find((f) => f.label === "Title")?.value || todo || view.title
  )
}

export type ItemExecution =
  GateBatchDecisionResult["items"][number]["execution"]

/** Thousands of messages take a while, and the gate finishes them by itself. */
export const CLEARING_TEXT = "Approved. eido is clearing it now."

/** What one approved item's reply says happened. Absent means the gate reported no execution. */
export function itemText(execution: ItemExecution, kind?: string): string {
  if (execution === undefined) return "Approved."
  if (execution === "executed") return "Done."
  if (execution === "running" && kind === "email.sort") return CLEARING_TEXT
  if (execution === "running")
    return "Approved and still running. If it does not finish, Activity lists it under Did not run."
  return OUTCOME_TEXT[execution]
}

/** The line above the results. `attention` is true when some write did not complete. */
export function resultSummary(items: GateBatchDecisionResult["items"]): {
  text: string
  attention: boolean
} {
  const failed = items.filter(
    ({ execution }) =>
      execution === "refused" ||
      execution === "failed" ||
      execution === "unknown"
  ).length
  const running = items.filter(
    ({ execution }) => execution === "running"
  ).length
  const parts = [`Approved ${items.length}.`]
  if (failed > 0) parts.push(`${failed} did not run.`)
  if (running > 0) parts.push(`${running} still running.`)
  return { text: parts.join(" "), attention: failed > 0 }
}

const REFUSAL: Readonly<Record<BatchReason, string>> = {
  duplicate: "The batch named a proposal twice.",
  not_found: "A proposal no longer exists.",
  not_pending: "A proposal was already decided.",
  stale: "A proposal was opened again after you reviewed it. Review it again.",
  changed: "A proposal no longer matched its hash, and the gate rejected it.",
  ineligible: "A proposal cannot be approved with the others.",
  signature: "Signature refused. The gate logged this.",
}

/** Why the gate refused a batch, naming the proposal when it named one. */
export function refusalText(reason?: BatchReason, title?: string): string {
  const why = reason ? REFUSAL[reason] : "The gate refused the approval."
  const which = title ? ` (${title})` : ""
  return `${why}${which} Nothing was approved.`
}

export const UNCONFIRMED_TEXT =
  "The gate's answer did not arrive, so the proposals may or may not be approved. Check the queue and Activity before trying again. Nothing runs twice."
