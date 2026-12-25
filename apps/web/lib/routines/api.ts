import {
  validateCoreApiRoutineDraft,
  validateCoreApiRoutines,
  validateCoreApiRoutineTry,
  validateGateRoutinesView,
  type CoreApiRoutineDraft,
  type CoreApiRoutines,
  type CoreApiRoutineTry,
  type GateRoutine,
  type GateRoutinesValue,
  type GateRoutinesView,
  type ValidationResult,
} from "@eido/schemas"
import { callGate } from "@/lib/admin/gate"
import { loadView, type ViewLoad } from "@/lib/owner-settings"
import { loadChoices } from "@/lib/queue/edit-choices"
import { parseMailAccount } from "@/lib/queue/mail-account"
import { sameRoutines } from "@/lib/routines/edit"
import { tracedFetch } from "@/lib/traced-fetch"

// The card's side of the routes for routines (ADR 0026). The gate keeps the list, and takes a new
// one over the hash of the one it replaces. Core says when each runs, tries one and drafts one.

const GATE_PATH = "/routines"
const CORE_URL = "/api/core/routines"

export const loadRoutines = (
  signal?: AbortSignal
): Promise<ViewLoad<GateRoutinesView>> =>
  loadView(GATE_PATH, validateGateRoutinesView, signal)

/** What saving the list came to. */
export type RoutinesSave =
  | { status: "saved"; view: GateRoutinesView }
  /** Another list is in force than the one this was made from. */
  | { status: "stale"; view: GateRoutinesView }
  | { status: "expired" }
  /** It was sent and nothing says what came of it. `check` looks again. */
  | { status: "unknown"; check: () => Promise<RoutinesSave> }
  | { status: "failed"; message: string }

const failed = (message: string): RoutinesSave => ({
  status: "failed",
  message,
})

/** What became of a list that was sent, by the one in force now. */
async function lookedUp(
  value: GateRoutinesValue,
  unchanged: string
): Promise<RoutinesSave> {
  const now = await loadRoutines()
  if (now.status === "expired") return { status: "expired" }
  if (now.status !== "ready")
    return { status: "unknown", check: () => lookedUp(value, unchanged) }
  const { view } = now
  const held = view.routines.map(({ routine }) => routine)
  if (view.verified && sameRoutines(held, value.routines))
    return { status: "saved", view }
  return view.hash === value.replaces
    ? failed(unchanged)
    : { status: "stale", view }
}

/** Puts the owner's whole list in place of the one it was made from. No passkey. */
export async function saveRoutines(
  value: GateRoutinesValue
): Promise<RoutinesSave> {
  const outcome = await callGate(
    `${GATE_PATH}/save`,
    validateGateRoutinesView,
    { method: "POST", body: value }
  )
  switch (outcome.kind) {
    case "ok":
      return { status: "saved", view: outcome.value }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
    case "invalid":
      return lookedUp(
        value,
        "No answer from your Mac. Nothing changed. Try again."
      )
    case "refused":
      if (outcome.status === 409)
        return lookedUp(value, "Not saved. Nothing changed. Try again.")
      return failed(
        outcome.message === undefined
          ? "Not saved. Nothing changed."
          : `Not saved: ${outcome.message}.`
      )
  }
}

/** Takes a suggested routine away. Undefined when that was not recorded. */
export async function declineRoutine(
  id: string
): Promise<GateRoutinesView | undefined> {
  const outcome = await callGate(
    `${GATE_PATH}/suggestions/decline`,
    validateGateRoutinesView,
    { method: "POST", body: { id } }
  )
  return outcome.kind === "ok" ? outcome.value : undefined
}

/** What core answered. `busy`: the model on the Mac is not ready. */
export type CoreAnswer<T> =
  | { status: "ready"; value: T }
  | { status: "busy" }
  | { status: "expired" }
  | { status: "error" }

async function callCore<T>(
  path: string,
  validate: (value: unknown) => ValidationResult<T>,
  signal: AbortSignal,
  body?: unknown
): Promise<CoreAnswer<T>> {
  try {
    const response = await tracedFetch(`${CORE_URL}${path}`, {
      cache: "no-store",
      signal,
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
    if (response.status === 401) return { status: "expired" }
    if (response.status === 503) return { status: "busy" }
    if (!response.ok) return { status: "error" }
    const checked = validate(await response.json())
    return checked.ok
      ? { status: "ready", value: checked.value }
      : { status: "error" }
  } catch {
    return { status: "error" }
  }
}

/** When each routine runs next, and its last runs. Undefined when core does not say. */
export async function loadRuns(
  signal: AbortSignal
): Promise<CoreApiRoutines | undefined> {
  const answer = await callCore("", validateCoreApiRoutines, signal)
  return answer.status === "ready" ? answer.value : undefined
}

/** Does the reading of a routine once and says what each change would be. Nothing is kept. */
export const tryRoutine = (
  routine: GateRoutine,
  signal: AbortSignal
): Promise<CoreAnswer<CoreApiRoutineTry>> =>
  callCore("/try", validateCoreApiRoutineTry, signal, { routine })

/** The owner's sentence as a routine to check. Nothing is saved. */
export const draftRoutine = (
  text: string,
  signal: AbortSignal
): Promise<CoreAnswer<CoreApiRoutineDraft>> =>
  callCore("/draft", validateCoreApiRoutineDraft, signal, { text })

/** An account eido can send from: the gate's name for it, and what the owner calls it. */
export type MailAccount = { connector: string; label: string }

/** Undefined when the gate does not say which there are. */
export async function loadMailAccounts(
  signal: AbortSignal
): Promise<readonly MailAccount[] | undefined> {
  const choices = await loadChoices({ source: "mailAccounts" }, signal)
  return choices.status === "ready"
    ? choices.options.map(({ value, label }) => ({
        connector: parseMailAccount(value).connector,
        label,
      }))
    : undefined
}
