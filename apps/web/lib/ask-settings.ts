import {
  validateGateInferenceRoutes,
  validateGateInferenceRoutesPrepared,
  validateGateInferenceRoutesSaved,
  validateGateSettingsTools,
  validateGateSettingsToolsPrepared,
  validateGateSettingsToolsSaved,
  type AccessConfirm,
  type AskSettingsProposal,
  type GateInferenceRoutes,
  type GateSettingsTools,
  type GateSettingsToolsPrepared,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { checkedRoutes } from "@/lib/admin/inference"
import { controlChallenge, submitControl } from "@/lib/admin/control"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import {
  changeStrength,
  isStale,
  narrow,
  opensAfterAll,
  settingHash,
  type NarrowTarget,
  type NarrowValues,
} from "@/lib/narrow"
import {
  routeChanges,
  toolChanges,
  type SettingChange,
} from "@/lib/settings-changes"

// Settings proposals from the Ask panel (issues 1163 and 1192, ADR 0015). Core only proposes; this
// device runs the ceremony. A tool-limit change is a `policy.set` on target `settings-tools` over
// the whole table, and an inference route change one on target `inference-routes` over the whole
// bucket list: each is prepared by the gate, checked here, and signed with the passkey. A folder
// change is reviewed and signed on the folder review page, which shows the folders the Mac finds;
// a manifest re-pin is signed on the Connections card. Both already run those ceremonies.

const TOOLS_PATH = "/permissions/tools"
const ROUTES_PATH = "/inference/routes"
const TOOLS_PREPARE_PATH = "/permissions/tools/prepare"
const TOOLS_COMPLETE_PATH = "/permissions/tools/complete"
const ROUTES_PREPARE_PATH = "/inference/routes/prepare"
const ROUTES_COMPLETE_PATH = "/inference/routes/complete"

/**
 * What saving a setting came to. `closed`: it only took something away and is in force, unsigned.
 * `opens`: the gate wants the passkey for it after all. `mismatch`: the gate prepared another change.
 * `stale`: the setting in force is no longer the one the change was made from. `late`: it waited too
 * long to be signed, or something else was prepared or closed since, so it can be asked for again.
 */
export type ToolLimitOutcome =
  | { status: "saved" }
  | { status: "closed" }
  | { status: "opens" }
  | { status: "cancelled" }
  | { status: "mismatch" }
  | { status: "stale" }
  | { status: "late" }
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

/**
 * Prepares the proposed table on the gate, checks it, signs it with the passkey and stores it.
 * `replaces` is the hash of the table it was made from.
 */
export async function signToolLimits(
  payload: GateSettingsTools,
  replaces: string
): Promise<ToolLimitOutcome> {
  const prepared = await callGate(
    TOOLS_PREPARE_PATH,
    validateGateSettingsToolsPrepared,
    { method: "POST", body: { table: payload, replaces } }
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
  return unsavedOutcome(saved)
}

/** The same for the proposed bucket list. */
export async function signInferenceRoutes(
  payload: GateInferenceRoutes,
  replaces: string
): Promise<ToolLimitOutcome> {
  const prepared = await callGate(
    ROUTES_PREPARE_PATH,
    validateGateInferenceRoutesPrepared,
    { method: "POST", body: { routes: payload, replaces } }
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
  return unsavedOutcome(saved)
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

/** Stores a setting that only takes something away, on a tap; `replaces` as for `narrow`. */
export async function closeSetting<T extends NarrowTarget>(
  target: T,
  value: NarrowValues[T],
  replaces?: string
): Promise<ToolLimitOutcome> {
  const outcome = await narrow(target, value, replaces)
  if (outcome.kind === "ok") return { status: "closed" }
  return opensAfterAll(outcome) ? { status: "opens" } : failedOutcome(outcome)
}

/**
 * What a card's change does now. `ready`: every difference between the list in force and the one
 * to sign, and how it is confirmed: a change that only takes something away is a tap. `stale`: it
 * was made from another list, so signing it could undo what the owner did since. `same`: it does
 * nothing. `unread`: the list in force could not be read, so what it does is not known.
 */
export type ProposalChange =
  | {
      status: "ready"
      changes: readonly SettingChange[]
      strength: AccessConfirm
    }
  | { status: "stale" }
  | { status: "same" }
  | { status: "unread"; outcome: ToolLimitOutcome }

async function changeFrom<T>(
  now: GateOutcome<T>,
  replaces: string,
  compare: (inForce: T) => {
    changes: readonly SettingChange[]
    strength: AccessConfirm
  }
): Promise<ProposalChange> {
  if (now.kind !== "ok")
    return { status: "unread", outcome: failedOutcome(now) }
  if ((await settingHash(now.value)) !== replaces) return { status: "stale" }
  const change = compare(now.value)
  return change.changes.length === 0
    ? { status: "same" }
    : { status: "ready", ...change }
}

/** Reads the list in force and compares the card's payload with it, never what core says of it. */
export async function proposalChange(
  ceremony: CardCeremony,
  signal?: AbortSignal
): Promise<ProposalChange> {
  if (ceremony.target === "settings-tools") {
    const { target, payload, replaces } = ceremony
    const now = await callGate(TOOLS_PATH, validateGateSettingsTools, {
      signal,
    })
    return changeFrom(now, replaces, (inForce) => ({
      changes: toolChanges(inForce, payload),
      strength: changeStrength(target, inForce, payload),
    }))
  }
  const { target, payload, replaces } = ceremony
  const now = await callGate(ROUTES_PATH, validateGateInferenceRoutes, {
    signal,
  })
  return changeFrom(now, replaces, (inForce) => ({
    changes: routeChanges(inForce, payload),
    strength: changeStrength(target, inForce, payload),
  }))
}

/**
 * Runs the card's change, once the list in force is still the one it was made from: a tap stores
 * it, else prepare, check on this device, passkey, complete. The gate compares the lists again.
 */
export async function signProposal(
  ceremony: CardCeremony,
  strength: AccessConfirm
): Promise<ToolLimitOutcome> {
  const now = await proposalChange(ceremony)
  if (now.status === "unread") return now.outcome
  if (now.status !== "ready") return { status: "stale" }
  if (ceremony.target === "settings-tools")
    return strength === "tap"
      ? closeSetting(ceremony.target, ceremony.payload, ceremony.replaces)
      : signToolLimits(ceremony.payload, ceremony.replaces)
  return strength === "tap"
    ? closeSetting(ceremony.target, ceremony.payload, ceremony.replaces)
    : signInferenceRoutes(ceremony.payload, ceremony.replaces)
}

/** The outcome for a gate answer that was not a save. Shared with the pages of signed settings. */
export function failedOutcome(
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>
): ToolLimitOutcome {
  switch (outcome.kind) {
    case "unreachable":
      return { status: "unreachable" }
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "refused":
      if (isStale(outcome)) return { status: "stale" }
      return outcome.message === undefined
        ? { status: "refused" }
        : { status: "refused", message: outcome.message }
    case "invalid":
      return { status: "refused" }
  }
}

/** The outcome for a signed change the gate did not save: here "stale" is about the signature. */
export const unsavedOutcome = (
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>
): ToolLimitOutcome =>
  isStale(outcome) ? { status: "late" } : failedOutcome(outcome)

/** What the card says when the ceremony ends, and whether it is an alert. */
export function outcomeMessage(outcome: ToolLimitOutcome): {
  role: "status" | "alert"
  text: string
} {
  switch (outcome.status) {
    case "saved":
      return { role: "status", text: "Signed and saved." }
    case "closed":
      return { role: "status", text: "Done." }
    case "opens":
      return {
        role: "alert",
        text: "This opens something, so it needs your passkey. Nothing changed.",
      }
    case "cancelled":
      return {
        role: "status",
        text: "The passkey prompt was cancelled. Nothing changed.",
      }
    case "mismatch":
      return {
        role: "alert",
        text: "eido prepared another change, so nothing was signed.",
      }
    case "stale":
      return {
        role: "alert",
        text: "This changed since you opened it. Nothing was saved.",
      }
    case "late":
      return {
        role: "alert",
        text: "This waited too long, or it changed since. Nothing was saved. Try again.",
      }
    case "expired":
      return {
        role: "alert",
        text: "Your session ended. Sign in again, then retry.",
      }
    case "unreachable":
      return {
        role: "alert",
        text: "No answer from your Mac. Nothing changed.",
      }
    case "refused":
      return {
        role: "alert",
        text:
          outcome.message ?? "eido did not take the change. Nothing changed.",
      }
  }
}
