import {
  validateGateSettingsToolsPrepared,
  validateGateSettingsToolsSaved,
  type GateSettingsTools,
  type GateSettingsToolsPrepared,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { controlChallenge, submitControl } from "@/lib/admin/control"
import { callGate } from "@/lib/admin/gate"

// Settings proposals from the Ask panel (issue 1163, ADR 0015). Core only proposes; this device runs
// the ceremony. A tool-limit change is a `policy.set` on target `settings-tools` over the whole
// table, prepared by the gate, checked here, and signed with the passkey. A manifest re-pin is
// signed on the Connectors page, which already runs that ceremony.

export const TOOLS_PREPARE_PATH = "/permissions/tools/prepare"
export const TOOLS_COMPLETE_PATH = "/permissions/tools/complete"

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
  if (prepared.kind !== "ok") return failed(prepared)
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
  return failed(saved)
}

function failed(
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
