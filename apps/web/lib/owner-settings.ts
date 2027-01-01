import {
  validateGatePassSaved,
  type GatePassPrepared,
  type ValidationResult,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { controlChallenge, submitControl } from "@/lib/admin/control"
import { stepUp } from "@/lib/admin/elevation"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import {
  failedOutcome,
  unsavedOutcome,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"

// One settings value the owner signs whole (`ownerTable` in the gate): prepared there, checked on
// this device, signed with the passkey, stored. And the reads that need a fresh passkey first.

function canonicalText(value: unknown): string | undefined {
  try {
    return new TextDecoder().decode(canonicalize(value))
  } catch {
    return undefined
  }
}

/** The parts of a prepared ceremony this device checks; every such route answers with them. */
export type PreparedSettings<T> = Pick<
  GatePassPrepared,
  "purpose" | "id" | "payloadHash" | "nonce" | "challenge"
> & { target: string; settings: T }

/**
 * Checks on this device that the gate prepared exactly the settings asked for, for this target:
 * the same canonical JSON, hashing to `payloadHash`, under the challenge over those values.
 */
export async function checkSettingsPrepared<T>(
  prepared: PreparedSettings<T>,
  want: { target: string; settings: T }
): Promise<boolean> {
  const text = canonicalText(want.settings)
  if (
    prepared.target !== want.target ||
    text === undefined ||
    canonicalText(prepared.settings) !== text ||
    (await sha256(canonicalize(prepared.settings))) !== prepared.payloadHash
  )
    return false
  return (await controlChallenge(prepared)) === prepared.challenge
}

/**
 * Prepares `settings` under `path`, checks them, signs them with the passkey and stores them.
 * `secrets` is read only at send time, so a secret is taken from its field at the last moment and
 * is never held in state. It is not part of what is signed. `replaces` is the `settingHash` of the
 * settings in force that the page showed.
 */
export async function signSettings<T>(options: {
  /** The route both steps are under: `<path>/prepare` and `<path>/complete`. */
  path: string
  target: string
  settings: T
  replaces: string
  validatePrepared: (value: unknown) => ValidationResult<PreparedSettings<T>>
  secrets?: () => Record<string, unknown>
}): Promise<ToolLimitOutcome> {
  const { path, target, settings, replaces, secrets } = options
  const prepared = await callGate(`${path}/prepare`, options.validatePrepared, {
    method: "POST",
    body: { settings, replaces },
  })
  if (prepared.kind !== "ok") return failedOutcome(prepared)
  if (!(await checkSettingsPrepared(prepared.value, { target, settings })))
    return { status: "mismatch" }
  const saved = await submitControl(
    prepared.value,
    `${path}/complete`,
    // Every such route answers `{ saved: true }`.
    validateGatePassSaved,
    () => ({ settings: prepared.value.settings, ...secrets?.() }),
    "authorization"
  )
  if (saved.kind === "ok") return { status: "saved" }
  if (saved.kind === "cancelled") return { status: "cancelled" }
  return unsavedOutcome(saved)
}

/** What a read behind a step-up came to, with the line to show when it did not work. */
export type ElevatedResult<T> =
  { status: "ok"; value: T } | { status: "failed"; message: string }

function reason(
  outcome: Exclude<GateOutcome<unknown> | { kind: "cancelled" }, { kind: "ok" }>
): string {
  switch (outcome.kind) {
    case "cancelled":
      return "The passkey prompt was cancelled."
    case "unreachable":
      return "No answer from your Mac. Check that Tailscale is connected."
    case "expired":
      return "Your session ended. Sign in again, then retry."
    case "refused":
      return outcome.message === undefined
        ? "eido did not do this."
        : `Not done: ${outcome.message}.`
    default:
      return "eido's answer could not be read."
  }
}

/** Calls an elevated route, asking for the passkey once when the session is not stepped up. */
export async function callElevated<T>(
  path: string,
  validate: (value: unknown) => ValidationResult<T>,
  body?: unknown
): Promise<ElevatedResult<T>> {
  const request = {
    method: "POST",
    ...(body === undefined ? {} : { body }),
  } as const
  let outcome = await callGate(path, validate, request)
  if (outcome.kind === "step-up") {
    const elevated = await stepUp()
    if (elevated.kind !== "ok")
      return { status: "failed", message: reason(elevated) }
    outcome = await callGate(path, validate, request)
  }
  return outcome.kind === "ok"
    ? { status: "ok", value: outcome.value }
    : { status: "failed", message: reason(outcome) }
}

/** What reading a page's view came to. */
export type ViewLoad<T> =
  | { status: "ready"; view: T }
  | { status: "expired" }
  | { status: "unreachable" }
  | { status: "error" }

/** What a page shows for the gate's answer to reading its view. */
export function viewOf<T>(outcome: GateOutcome<T>): ViewLoad<T> {
  switch (outcome.kind) {
    case "ok":
      return { status: "ready", view: outcome.value }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
      return { status: "unreachable" }
    default:
      return { status: "error" }
  }
}

/** Reads a settings page's view from the gate. */
export async function loadView<T>(
  path: string,
  validate: (value: unknown) => ValidationResult<T>,
  signal?: AbortSignal
): Promise<ViewLoad<T>> {
  return viewOf(
    await callGate(path, validate, signal === undefined ? {} : { signal })
  )
}
