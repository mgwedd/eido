// What to do when one change in a batch stops the rest: say which one and why, prepare it again so
// the owner can look at it, or approve the others without it.
import type { GatePrepareApproval } from "@eido/schemas"
import {
  batchStrength,
  prepareBatch,
  signBatch,
  tapBatch,
  type BatchOutcome,
  type BatchReason,
} from "@/lib/approval/batch"
import { signApproval } from "@/lib/approval/sign"
import { forgetQueue, loadQueue } from "@/lib/queue/api"
import { canJoin } from "@/lib/queue/batch"
import type { LapsedIntent } from "@/lib/queue/lapsed"
import type { PendingIntent } from "@/lib/today"

/** Why one change stopped the others. */
export type StopReason = "changed" | "reopened" | "gone" | "alone"

export type Stop = {
  /** The change that stopped them, by the id it was reviewed under. */
  id: string
  why: StopReason
  /** The id to prepare to see it as it is now; absent when it can't go with the others any more. */
  look?: string
}

/** What waits, as it was just read. `total`: how many in all, when that is more than are listed. */
export type Waiting = {
  intents: PendingIntent[]
  total?: number
  /** What lapsed in the last few days. Absent when nothing did. */
  lapsed?: LapsedIntent[]
}

/** "Garden plan changed, so nothing was approved yet." */
export function stopText(name: string, why: StopReason): string {
  const what = {
    changed: "changed",
    reopened: "was opened somewhere else",
    gone: "is no longer waiting",
    alone: "has to be approved on its own",
  }[why]
  return `${name} ${what}, so nothing was approved yet.`
}

const WHY: Readonly<Partial<Record<BatchReason, StopReason>>> = {
  changed: "changed",
  stale: "reopened",
  not_pending: "gone",
  not_found: "gone",
  ineligible: "alone",
}

export const stopReason = (
  reason: BatchReason | undefined
): StopReason | undefined => (reason === undefined ? undefined : WHY[reason])

/**
 * What became of the change that stopped a batch, from the queue as it is now. An edit makes a new
 * change in place of the old one, so one that is gone may only have changed. The gate does not
 * always name it: then it is the first of them that no longer waits, or it stays unknown.
 */
export async function findStop(
  ids: readonly string[],
  named: string | undefined,
  why: StopReason
): Promise<{ stop?: Stop; waiting?: Waiting }> {
  // The gate just said that the list is not what it was.
  forgetQueue()
  const load = await loadQueue()
  if (!load.ok) {
    if (named === undefined) return {}
    const still = why === "changed" || why === "reopened"
    return { stop: { id: named, why, ...(still ? { look: named } : {}) } }
  }
  const waiting: Waiting = {
    intents: load.value,
    ...(load.total === undefined ? {} : { total: load.total }),
  }
  const { intents } = waiting
  const waits = (id: string) => intents.some((intent) => intent.id === id)
  const id = named ?? ids.find((one) => !waits(one))
  if (id === undefined) return { waiting }
  const edited = intents.find((intent) => intent.editedFrom === id)
  const now = edited ?? intents.find((intent) => intent.id === id)
  if (now === undefined) return { stop: { id, why: "gone" }, waiting }
  if (
    why === "alone" ||
    !canJoin(
      now,
      intents.filter((intent) => intent.id !== id && ids.includes(intent.id))
    )
  )
    return { stop: { id, why: "alone" }, waiting }
  return {
    stop: {
      id,
      why: edited === undefined && why === "reopened" ? why : "changed",
      look: now.id,
    },
    waiting,
  }
}

export type Refreshed =
  | { ok: true; items: GatePrepareApproval[] }
  | { ok: false; stoppedBy: string; why: StopReason }
  | { ok: false; stoppedBy?: undefined; code: "network" | "unauthenticated" }

/**
 * The same changes prepared once more, for a passkey asked for again. Each has to be word for word
 * the one that was on screen.
 */
export async function prepareAgain(
  seen: readonly GatePrepareApproval[]
): Promise<Refreshed> {
  const again = await prepareBatch(seen.map(({ intentId }) => intentId))
  if (!again.ok) {
    const { code } = again.error
    if (code === "unauthenticated" || code === "network")
      return { ok: false, code }
    return {
      ok: false,
      stoppedBy: again.intentId,
      why: code === "payload_changed" ? "changed" : "gone",
    }
  }
  const other = again.items.find(
    (item, index) => item.payloadHash !== seen[index]?.payloadHash
  )
  return other === undefined
    ? again
    : { ok: false, stoppedBy: other.intentId, why: "changed" }
}

/** Approves what is left as one: a tap for all, or one passkey, also when only one is left. */
export async function approveTogether(
  items: readonly GatePrepareApproval[]
): Promise<BatchOutcome> {
  if (batchStrength(items) === "tap") return tapBatch(items)
  const [only, ...more] = items
  return only === undefined || more.length > 0
    ? signBatch(items)
    : signOne(only)
}

async function signOne(item: GatePrepareApproval): Promise<BatchOutcome> {
  const { intentId } = item
  const signed = await signApproval(item)
  if (signed.ok)
    return {
      status: "approved",
      result: { items: [{ intentId, execution: signed.value.execution }] },
    }
  switch (signed.error.code) {
    case "cancelled":
    case "unauthenticated":
      return { status: signed.error.code }
    case "payload_changed":
      return { status: "payload_changed", intentId }
    case "verification_failed":
      return { status: "refused", reason: "signature" }
    case "already_decided":
    case "forbidden":
    case "not_found":
      return { status: "refused", reason: "not_pending", intentId }
    default:
      return { status: "unconfirmed" }
  }
}
