import { validateStackUpdate, type StackUpdate } from "@eido/schemas"
import {
  prepareControl,
  submitControl,
  type SubmitOutcome,
} from "@/lib/admin/control"
import { anyJson, callGate, type GateOutcome } from "@/lib/admin/gate"

export type UpdateOffer = NonNullable<StackUpdate["offer"]>
export type UpdateRun = NonNullable<StackUpdate["run"]>
export type UpdateLast = NonNullable<StackUpdate["last"]>
export type UpdateNews = UpdateOffer["news"][number]

export const loadUpdate = (
  signal: AbortSignal
): Promise<GateOutcome<StackUpdate>> =>
  callGate("/update", validateStackUpdate, { signal })

export const lookForUpdate = (): Promise<GateOutcome<StackUpdate>> =>
  callGate("/update/look", validateStackUpdate, { body: {} })

/** Asks for the version eido went back from: it is offered once more. */
export const offerAgain = (): Promise<GateOutcome<unknown>> =>
  callGate("/update/again", anyJson, { body: {} })

export const markSeen = (): Promise<GateOutcome<unknown>> =>
  callGate("/update/seen", anyJson, { body: {} })

/** The control ceremony that approves one install (ADR 0025). */
export const UPDATE_TARGET = "stack_update:install"

const isExpired = (offer: UpdateOffer, now: number): boolean =>
  Date.parse(offer.expiresAt) <= now

/**
 * What approving came to. `sent`: the signature left this device. When no answer came back the Mac
 * may have started all the same, so that counts as sent too and the card asks what runs.
 */
export type ApproveOutcome =
  | { status: "sent" }
  | { status: "cancelled" }
  | { status: "too-late" }
  | { status: "mismatch" }
  | { status: "failed"; message: string }

function failed(
  outcome: Exclude<
    SubmitOutcome<unknown>,
    { kind: "ok" } | { kind: "cancelled" }
  >
): ApproveOutcome {
  switch (outcome.kind) {
    case "unreachable":
      return {
        status: "failed",
        message: "eido did not answer. Nothing was installed.",
      }
    case "expired":
    case "step-up":
      return {
        status: "failed",
        message: "You are signed out. Sign in, then try again.",
      }
    case "refused":
      return {
        status: "failed",
        message:
          outcome.message === undefined
            ? "The Mac refused the update. Nothing was installed."
            : `Not installed: ${outcome.message.replace(/\.$/, "")}.`,
      }
    default:
      return {
        status: "failed",
        message: "The answer could not be read. Nothing was installed.",
      }
  }
}

/**
 * Approves the offer on screen with the passkey. The gate prepares the approval; this device then
 * works out the payload's hash and the challenge itself, and signs only when the payload says
 * exactly what the card shows: this version, from this one, under this offer.
 */
export async function approveUpdate(
  offer: UpdateOffer,
  now: () => number = Date.now
): Promise<ApproveOutcome> {
  if (isExpired(offer, now())) return { status: "too-late" }
  const prepared = await prepareControl({
    preparePath: "/update/prepare",
    prepareBody: { commit: offer.commit },
    target: UPDATE_TARGET,
    payload: {
      action: "update.install",
      commit: offer.commit,
      expiresAt: offer.expiresAt,
      from: offer.from,
      offer: offer.id,
    },
  })
  if (prepared.kind === "mismatch") return { status: "mismatch" }
  if (prepared.kind !== "ok") return failed(prepared)
  const sent = await submitControl(
    prepared.value,
    "/update/complete",
    anyJson,
    () => ({ payload: prepared.value.payload }),
    "authorization"
  )
  switch (sent.kind) {
    case "cancelled":
      return { status: "cancelled" }
    case "ok":
    case "unreachable":
    case "invalid":
      return { status: "sent" }
    default:
      return failed(sent)
  }
}
