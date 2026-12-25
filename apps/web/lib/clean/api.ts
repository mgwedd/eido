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
import { goToUnlock } from "@/lib/auth/unlock"
import { READ_LIMIT_MS, tracedFetch } from "@/lib/traced-fetch"

// The text cleaner's calls. Finding, saving and restoring run in the gate on the Mac, so every
// device the owner signs in on shows the same saved texts. Nothing here is logged or kept.

/** The local model gets 25 seconds for the names, and then core answers with those it has. */
const NAMES_LIMIT_MS = 35_000

/** Once the session is over the page goes, and the private text on it with it. */
const callCleaner: typeof callGate = async (path, validate, init) => {
  const outcome = await callGate(path, validate, init)
  if (outcome.kind === "expired") goToUnlock()
  return outcome
}

export const findDetails = (
  body: GateCleanFindRequest,
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanFound>> =>
  callCleaner("/clean/find", validateGateCleanFound, {
    body,
    signal,
    limitMs: READ_LIMIT_MS,
  })

export const loadSaved = (
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanShares>> =>
  callCleaner("/clean/saved", validateGateCleanShares, { signal })

export const saveClean = (
  body: GateCleanSaveRequest
): Promise<GateOutcome<GateCleanShares>> =>
  callCleaner("/clean/save", validateGateCleanShares, { body })

export const deleteSaved = (
  letters: string
): Promise<GateOutcome<GateCleanShares>> =>
  callCleaner("/clean/delete", validateGateCleanShares, { body: { letters } })

export const restoreAnswer = (
  body: GateCleanRestoreRequest,
  signal?: AbortSignal
): Promise<GateOutcome<GateCleanRestored>> =>
  callCleaner("/clean/restore", validateGateCleanRestored, {
    body,
    signal,
    limitMs: READ_LIMIT_MS,
  })

/** The names core's index and local model see in the text, or undefined when core can't say. */
export async function findNames(
  text: string,
  signal: AbortSignal
): Promise<CoreApiCleanNames | undefined> {
  try {
    const response = await tracedFetch(
      "/api/core/clean/names",
      {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal,
      },
      NAMES_LIMIT_MS
    )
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
