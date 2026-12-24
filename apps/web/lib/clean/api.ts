import {
  validateCoreApiCleanNames,
  validateGateCleanFound,
  validateGateCleanRestored,
  validateGateCleanShares,
  type CoreApiCleanNames,
  type GateCleanFindRequest,
  type GateCleanFound,
  type GateCleanRestoreRequest,
  type GateCleanRestored,
  type GateCleanSaveRequest,
  type GateCleanShares,
} from "@eido/schemas"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { tracedFetch } from "@/lib/traced-fetch"

// The text cleaner's calls. Finding, saving and restoring run in the gate on the Mac, so every
// device the owner signs in on shows the same saved texts. Nothing here is logged or kept.

export const findDetails = (
  body: GateCleanFindRequest,
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanFound>> =>
  callGate("/clean/find", validateGateCleanFound, { body, signal })

export const loadSaved = (
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanShares>> =>
  callGate("/clean/saved", validateGateCleanShares, { signal })

export const saveClean = (
  body: GateCleanSaveRequest
): Promise<GateOutcome<GateCleanShares>> =>
  callGate("/clean/save", validateGateCleanShares, { body })

export const deleteSaved = (
  letters: string
): Promise<GateOutcome<GateCleanShares>> =>
  callGate("/clean/delete", validateGateCleanShares, { body: { letters } })

export const restoreAnswer = (
  body: GateCleanRestoreRequest,
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanRestored>> =>
  callGate("/clean/restore", validateGateCleanRestored, { body, signal })

/** The names core's index and local model see in the text, or undefined when core can't say. */
export async function findNames(
  text: string,
  signal: AbortSignal
): Promise<CoreApiCleanNames | undefined> {
  try {
    const response = await tracedFetch("/api/core/clean/names", {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal,
    })
    if (!response.ok) return undefined
    const parsed = validateCoreApiCleanNames(await response.json())
    return parsed.ok ? parsed.value : undefined
  } catch {
    return undefined
  }
}

/** Why a call did not work, in the owner's words. */
export function problem(
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>
): string {
  switch (outcome.kind) {
    case "unreachable":
      return "Your Mac isn’t answering. Check that it’s on and connected."
    case "expired":
      return "Your session ended. Sign in again."
    case "refused":
      return outcome.code === "clean_full"
        ? "You have a hundred saved texts. Delete one first."
        : "eido can’t do that right now. Try again."
    default:
      return "eido can’t do that right now. Try again."
  }
}
