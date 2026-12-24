// The words and rules of the waiting card's batch approval, apart from the component.
import type {
  AccessConfirm,
  GateBatchDecisionResult,
  Intent,
} from "@eido/schemas"
import {
  BATCH_MAX,
  BATCH_MIN,
  TAP_MAX,
  type BatchReason,
} from "@/lib/approval/batch"
import { strengthOf } from "@/lib/approval/sign"
import { OUTCOME_TEXT } from "@/lib/exec-outcome"
import type { CardView } from "@/lib/queue/card"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"
import type { PendingIntent } from "@/lib/today"

/**
 * How a proposal may be approved with others: with one tap, under one passkey (the gate says which
 * kinds), or, when undefined, only on its own. One with flagged text is looked at alone, and so is
 * one that asks for a value.
 */
export function togetherBy(intent: PendingIntent): AccessConfirm | undefined {
  if (intent.injection !== undefined || intent.kind === "confirm.field")
    return undefined
  if (strengthOf(intent) === "tap") return "tap"
  return intent.batchEligible === true ? "passkey" : undefined
}

const allTaps = (intents: readonly PendingIntent[]) =>
  intents.every((intent) => togetherBy(intent) === "tap")
const allSigned = (intents: readonly PendingIntent[]) =>
  intents.every((intent) => intent.batchEligible === true)

/** The most that can go with these. */
export const mostWith = (chosen: readonly PendingIntent[]): number =>
  allTaps(chosen) ? TAP_MAX : BATCH_MAX

/** Whether a proposal can be approved in one go with those chosen already. */
export function canJoin(
  intent: PendingIntent,
  chosen: readonly PendingIntent[]
): boolean {
  if (togetherBy(intent) === undefined) return false
  const all = [...chosen, intent]
  return (allTaps(all) || allSigned(all)) && all.length <= mostWith(all)
}

/** The proposals that may be approved with others, in queue order. */
export const batchable = (intents: readonly PendingIntent[]): PendingIntent[] =>
  intents.filter((intent) => togetherBy(intent) !== undefined)

/** Whether there are enough to approve several in one go. */
export const canBatch = (intents: readonly PendingIntent[]): boolean =>
  [
    intents.filter((intent) => togetherBy(intent) === "tap"),
    batchable(intents).filter((intent) => intent.batchEligible === true),
  ].some((list) => list.length >= BATCH_MIN)

/**
 * What "Select all" ticks, oldest first: every proposal that can go together, or, when some need
 * the passkey and cannot, the ones that take a tap. One whose to-do is already done or cancelled in
 * Things is left for the owner to look at.
 */
export function selectable(
  intents: readonly PendingIntent[],
  todos: ThingsTodos
): string[] {
  const free = batchable(intents).filter(
    ({ thingsTodoId }) =>
      thingsTodoId === undefined ||
      settledNote(todos.get(thingsTodoId)) === undefined
  )
  const taps = free.filter((intent) => togetherBy(intent) === "tap")
  const signed = free.filter((intent) => intent.batchEligible === true)
  const picked =
    signed.length === free.length && free.length <= BATCH_MAX
      ? free
      : taps.length >= BATCH_MIN
        ? taps
        : signed
  return picked.slice(0, mostWith(picked)).map(({ id }) => id)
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
  "file.create": FILES,
  "file.rename": FILES,
  "file.move": FILES,
  "file.delete": FILES,
  "confirm.field": "needs you to check a value",
}

const REASONS: Readonly<Record<string, string | undefined>> = ALONE

/** "One at a time: goes to another person". The gate decides; this only says why. */
export function aloneText(intent: PendingIntent): string {
  const why =
    intent.injection === undefined
      ? REASONS[intent.kind]
      : "contains flagged text"
  return why === undefined ? "One at a time" : `One at a time: ${why}`
}

/** Why one that may go with others cannot go with these. */
export const apartText = (intent: PendingIntent): string =>
  togetherBy(intent) === "passkey"
    ? "Needs your passkey, so not with these"
    : "Takes only a tap, so not with these"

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

/** What one approved item's reply says happened. Absent means the gate reported no execution. */
export function itemText(execution: ItemExecution): string {
  if (execution === undefined) return "Approved."
  if (execution === "executed") return "Done."
  if (execution === "running")
    return "Approved and still running. If it does not finish, What eido did lists it."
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
  not_pending:
    "A proposal is no longer waiting, or your access rules no longer let it be done.",
  stale: "A proposal was opened again after you reviewed it. Review it again.",
  changed: "A proposal no longer matched its hash, and the gate rejected it.",
  ineligible: "A proposal can only be approved on its own.",
  signature: "Signature refused. The gate logged this.",
}

/** What a reason means when nothing was signed. */
const TAP_REFUSAL: Readonly<Partial<Record<BatchReason, string>>> = {
  changed: "A proposal changed since you looked at it. Review it again.",
  ineligible: "A proposal takes your passkey. Approve it on its own.",
}

/** Why the gate refused a batch, naming the proposal when it named one. */
export function refusalText(
  reason: BatchReason | undefined,
  title: string | undefined,
  strength: AccessConfirm
): string {
  const why =
    reason === undefined
      ? "The gate refused the approval."
      : ((strength === "tap" ? TAP_REFUSAL[reason] : undefined) ??
        REFUSAL[reason])
  const which = title ? ` (${title})` : ""
  return `${why}${which} Nothing was approved.`
}

export const UNCONFIRMED_TEXT =
  "The gate's answer did not arrive, so the proposals may or may not be approved. Look at the list and What eido did before trying again. Nothing runs twice."
