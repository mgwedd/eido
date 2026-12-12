import {
  validateGateInferenceRoutesPrepared,
  validateGateInferenceRoutesSaved,
  validateGateSettingsToolsPrepared,
  validateGateSettingsToolsSaved,
  type AskSettingsProposal,
  type GateInferenceRoutes,
  type GateSettingsTools,
  type GateSettingsToolsPrepared,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { checkedRoutes } from "@/lib/admin/inference"
import { controlChallenge, submitControl } from "@/lib/admin/control"
import { callGate } from "@/lib/admin/gate"

// Settings proposals from the Ask panel (issues 1163 and 1192, ADR 0015). Core only proposes; this
// device runs the ceremony. A tool-limit change is a `policy.set` on target `settings-tools` over
// the whole table, and an inference route change one on target `inference-routes` over the whole
// bucket list: each is prepared by the gate, checked here, and signed with the passkey. A folder
// change is reviewed and signed on the folder review page, which shows the folders the Mac finds;
// a manifest re-pin is signed on the Connectors page. Both already run those ceremonies.

export const TOOLS_PREPARE_PATH = "/permissions/tools/prepare"
export const TOOLS_COMPLETE_PATH = "/permissions/tools/complete"
export const ROUTES_PREPARE_PATH = "/inference/routes/prepare"
export const ROUTES_COMPLETE_PATH = "/inference/routes/complete"

/** What signing a tool-limit proposal came to. `mismatch`: the gate prepared another change. */
export type ToolLimitOutcome =
  | { status: "saved" }
  | { status: "cancelled" }
  | { status: "mismatch" }
  | { status: "expired" }
  | { status: "unreachable" }
  | { status: "refused"; message?: string }

/** A card's state: nothing yet, the ceremony running, or how it ended. */
export type SettingsProposalState = ToolLimitOutcome | { status: "signing" }

function canonicalText(value: unknown): string | undefined {
  try {
    return new TextDecoder().decode(canonicalize(value))
  } catch {
    return undefined
  }
}

/**
 * Checks on this device that the gate prepared exactly the proposed table: the same canonical
 * JSON, hashing to `payloadHash`, under the control-ceremony challenge over those values.
 */
export async function checkToolsPrepared(
  prepared: GateSettingsToolsPrepared,
  payload: GateSettingsTools
): Promise<boolean> {
  const want = canonicalText(payload)
  if (want === undefined || canonicalText(prepared.table) !== want) return false
  if ((await sha256(canonicalize(prepared.table))) !== prepared.payloadHash)
    return false
  return (await controlChallenge(prepared)) === prepared.challenge
}

/** Prepares the proposed table on the gate, checks it, signs it with the passkey and stores it. */
export async function signToolLimits(
  payload: GateSettingsTools
): Promise<ToolLimitOutcome> {
  const prepared = await callGate(
    TOOLS_PREPARE_PATH,
    validateGateSettingsToolsPrepared,
    { method: "POST", body: payload }
  )
  if (prepared.kind !== "ok") return failedOutcome(prepared)
  if (!(await checkToolsPrepared(prepared.value, payload)))
    return { status: "mismatch" }
  const table = prepared.value.table
  const saved = await submitControl(
    prepared.value,
    TOOLS_COMPLETE_PATH,
    validateGateSettingsToolsSaved,
    () => ({ table }),
    "authorization"
  )
  if (saved.kind === "ok") return { status: "saved" }
  if (saved.kind === "cancelled") return { status: "cancelled" }
  return failedOutcome(saved)
}

/** Prepares the proposed bucket list on the gate, checks it, signs it with the passkey and stores it. */
export async function signInferenceRoutes(
  payload: GateInferenceRoutes
): Promise<ToolLimitOutcome> {
  const prepared = await callGate(
    ROUTES_PREPARE_PATH,
    validateGateInferenceRoutesPrepared,
    { method: "POST", body: payload }
  )
  if (prepared.kind !== "ok") return failedOutcome(prepared)
  if (!(await checkedRoutes(payload, prepared.value)))
    return { status: "mismatch" }
  const routes = prepared.value.routes
  const saved = await submitControl(
    prepared.value,
    ROUTES_COMPLETE_PATH,
    validateGateInferenceRoutesSaved,
    () => ({ routes }),
    "authorization"
  )
  if (saved.kind === "ok") return { status: "saved" }
  if (saved.kind === "cancelled") return { status: "cancelled" }
  return failedOutcome(saved)
}

type Ceremony = AskSettingsProposal["ceremony"]

/** A ceremony this card signs itself: the ones it can check whole on this device. */
export type CardCeremony = Extract<
  Ceremony,
  { target: "settings-tools" | "inference-routes" }
>

export function signedOnCard(ceremony: Ceremony): ceremony is CardCeremony {
  return (
    ceremony.purpose === "policy.set" &&
    (ceremony.target === "settings-tools" ||
      ceremony.target === "inference-routes")
  )
}

/** Runs the card's ceremony: prepare, check on this device, passkey, complete. */
export function signProposal(
  ceremony: CardCeremony
): Promise<ToolLimitOutcome> {
  return ceremony.target === "settings-tools"
    ? signToolLimits(ceremony.payload)
    : signInferenceRoutes(ceremony.payload)
}

/** The outcome for a gate answer that was not a save. Shared with the Claude access page. */
export function failedOutcome(
  outcome:
    | { kind: "unreachable" | "expired" | "step-up" | "invalid" }
    | { kind: "refused"; message?: string }
): ToolLimitOutcome {
  switch (outcome.kind) {
    case "unreachable":
      return { status: "unreachable" }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "refused":
      return outcome.message === undefined
        ? { status: "refused" }
        : { status: "refused", message: outcome.message }
    case "invalid":
      return { status: "refused" }
  }
}

/** What the card says when the ceremony ends, and whether it is an alert. */
export function outcomeMessage(outcome: ToolLimitOutcome): {
  role: "status" | "alert"
  text: string
} {
  switch (outcome.status) {
    case "saved":
      return { role: "status", text: "Signed and saved." }
    case "cancelled":
      return {
        role: "status",
        text: "The passkey prompt was cancelled. Nothing changed.",
      }
    case "mismatch":
      return {
        role: "alert",
        text: "The gate prepared a different change. Nothing was signed.",
      }
    case "expired":
      return {
        role: "alert",
        text: "Your session ended. Sign in again, then retry.",
      }
    case "unreachable":
      return {
        role: "alert",
        text: "The gate did not answer. Nothing changed.",
      }
    case "refused":
      return {
        role: "alert",
        text:
          outcome.message ?? "The gate refused the change. Nothing changed.",
      }
  }
}
