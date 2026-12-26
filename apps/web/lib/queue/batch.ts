// The words and rules of approving several changes in the waiting card, apart from the component.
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
 * How a change may be approved with others: with one tap, under one passkey (the gate says which),
 * or, when undefined, only on its own. One with flagged text is looked at alone, and so is one that
 * asks for a value.
 */
export function togetherBy(intent: PendingIntent): AccessConfirm | undefined {
  if (
    intent.alone === true ||
    intent.injection !== undefined ||
    intent.kind === "confirm.field"
  )
    return undefined
  if (strengthOf(intent) === "tap") return "tap"
  return intent.batchEligible === true ? "passkey" : undefined
}

/** Thousands of messages in one line: it never goes with anything but another of its kind. */
const clearsInbox = (intent: PendingIntent): boolean =>
  intent.kind === "email.sort"

const allTaps = (intents: readonly PendingIntent[]) =>
  intents.every((intent) => togetherBy(intent) === "tap")
/** Whether one passkey can cover these, as the gate has it. */
const allSigned = (intents: readonly PendingIntent[]) =>
  intents.every((intent) => intent.batchEligible === true) &&
  (intents.every(clearsInbox) || !intents.some(clearsInbox))

/** The most that can go with these. */
export const mostWith = (chosen: readonly PendingIntent[]): number =>
  allTaps(chosen) ? TAP_MAX : BATCH_MAX

/** Whether a change can be approved in one go with those chosen already. */
export function canJoin(
  intent: PendingIntent,
  chosen: readonly PendingIntent[]
): boolean {
  if (togetherBy(intent) === undefined) return false
  const all = [...chosen, intent]
  return (allTaps(all) || allSigned(all)) && all.length <= mostWith(all)
}

/**
 * The changes that may be approved with others, in queue order. On a device without a passkey,
 * those that take a tap.
 */
export const batchable = (
  intents: readonly PendingIntent[],
  passkey = true
): PendingIntent[] =>
  intents.filter((intent) => {
    const by = togetherBy(intent)
    return by !== undefined && (passkey || by === "tap")
  })

/** Whether there are enough to approve several in one go. */
export const canBatch = (
  intents: readonly PendingIntent[],
  passkey = true
): boolean => {
  const signed = batchable(intents, passkey).filter(
    (intent) => intent.batchEligible === true
  )
  return [
    batchable(intents, false),
    signed.filter((intent) => !clearsInbox(intent)),
    signed.filter(clearsInbox),
  ].some((list) => list.length >= BATCH_MIN)
}

/**
 * What "Select all" ticks, oldest first: every change that can go together, or, when some need
 * the passkey and cannot, the ones that take a tap. The ones that clear an inbox are ticked when
 * one of them is chosen already, or when nothing else goes together. One whose to-do is already
 * done or cancelled in Things is left for the owner to look at.
 */
export function selectable(
  intents: readonly PendingIntent[],
  todos: ThingsTodos,
  passkey = true,
  chosen: readonly PendingIntent[] = []
): string[] {
  const open = batchable(intents, passkey).filter(
    ({ thingsTodoId }) =>
      thingsTodoId === undefined ||
      settledNote(todos.get(thingsTodoId)) === undefined
  )
  const sorts = open.filter(clearsInbox)
  const others = open.filter((intent) => !clearsInbox(intent))
  const free =
    sorts.length >= BATCH_MIN &&
    (chosen.some(clearsInbox) || !canBatch(others, passkey))
      ? sorts
      : others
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
  "email.sort": MAILBOX,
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

/** Why one that may go with others cannot go with those chosen, or not on this device. */
export const apartText = (
  intent: PendingIntent,
  chosen: readonly PendingIntent[],
  passkey = true
): string =>
  togetherBy(intent) === "passkey" && !passkey
    ? "Needs a passkey, and this device has none"
    : clearsInbox(intent) !== chosen.some(clearsInbox)
      ? "Clearing an inbox is approved apart, so not with these"
      : togetherBy(intent) === "passkey"
        ? "Needs your passkey, so not with these"
        : "Takes only a tap, so not with these"

/**
 * What a result or a refusal calls a change: its own title, so two of one kind can be told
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
    return "Still running. What eido did says how it ends."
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

/** Why none of a batch was approved, where no one change is at fault. */
export const refusalText = (
  reason: BatchReason | undefined,
  strength: AccessConfirm
): string =>
  reason === "signature" && strength === "passkey"
    ? "Your passkey wasn’t accepted. Nothing was approved."
    : "eido couldn't approve these. Nothing was approved."

export const UNCONFIRMED_TEXT =
  "No answer from your Mac, so these may or may not be approved. Check the list before you try again. Nothing runs twice."
