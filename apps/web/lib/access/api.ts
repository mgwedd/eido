import {
  validateAccessTryAnswer,
  validateGateAccessDrops,
  validateGateAccessPrepared,
  validateGateAccessSwitchedOn,
  validateGateAccessView,
  validatePasswordNotice,
  type AccessConfirm,
  type AccessTryAnswer,
  type AccessTryRequest,
  type GateAccessValue,
  type GateAccessView,
  type PasswordNotice,
  type PasswordNoticeAnswer,
} from "@eido/schemas"
import { sameRules } from "@/lib/access/draft"
import { submitControl } from "@/lib/admin/control"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import {
  checkSettingsPrepared,
  viewOf,
  type ViewLoad,
} from "@/lib/owner-settings"
import { tracedFetch } from "@/lib/traced-fetch"

// The access editor's side of the gate and core routes (ADR 0023). Opening is a signed policy.set
// ceremony over the whole rules and the hash of the ones they replace, prepared by the gate and
// checked on this device before the passkey is asked for. Closing is one request.

const ACCESS_PATH = "/access"

/** `older`: the gate has no such page, because it is from before the access rules. */
export type AccessLoad = ViewLoad<GateAccessView> | { status: "older" }

export async function loadAccess(signal?: AbortSignal): Promise<AccessLoad> {
  const outcome = await callGate(
    ACCESS_PATH,
    validateGateAccessView,
    signal === undefined ? {} : { signal }
  )
  if (outcome.kind === "refused" && outcome.status === 404)
    return { status: "older" }
  return viewOf(outcome)
}

/** What saving came to. */
export type AccessSave =
  | { status: "saved"; view: GateAccessView }
  /** The rules changed since they were opened: these are the ones in force now. */
  | { status: "stale"; view: GateAccessView }
  /** The gate says it opens something, so it takes the passkey after all. */
  | { status: "opens" }
  /** The gate did not take the passkey. */
  | { status: "refused" }
  | { status: "cancelled" }
  | { status: "expired" }
  /** It was sent and no answer came, nor to reading the rules after it. `check` reads them again. */
  | { status: "unknown"; check: () => Promise<AccessSave> }
  | { status: "failed"; message: string }

const failed = (message: string): AccessSave => ({ status: "failed", message })

type NotOk = Exclude<GateOutcome<unknown>, { kind: "ok" }>

const NOT_SAVED = "Not saved. Nothing changed."
const NO_ANSWER = "No answer from your Mac. Nothing changed. Try again."

/**
 * What became of rules that were sent when no answer came: the rules in force say. They are the
 * ones sent, still the ones from before, or something else again.
 */
async function lookedUp(
  value: GateAccessValue,
  unchanged: string
): Promise<AccessSave> {
  const now = await loadAccess()
  if (now.status === "expired") return { status: "expired" }
  if (now.status !== "ready")
    return { status: "unknown", check: () => lookedUp(value, unchanged) }
  if (now.view.hash === value.replaces) return failed(unchanged)
  return sameRules(now.view.rules, value.rules)
    ? { status: "saved", view: now.view }
    : { status: "stale", view: now.view }
}

/** What a refusal comes to. A 409 is told apart by its code, or by reading the rules again. */
async function refusal(
  outcome: Extract<NotOk, { kind: "refused" }>,
  replaces: string
): Promise<AccessSave> {
  if (outcome.status !== 409)
    return failed(
      outcome.message === undefined
        ? NOT_SAVED
        : `Not saved: ${outcome.message}.`
    )
  if (outcome.code === "opens_access") return { status: "opens" }
  const now = await loadAccess()
  if (now.status === "expired") return { status: "expired" }
  if (now.status !== "ready") return failed(NOT_SAVED)
  if (now.view.hash !== replaces) return { status: "stale", view: now.view }
  // The one other thing the gate refuses here is a signature over exactly these rules.
  if (outcome.code === "already_decided") return { status: "refused" }
  // The same rules still stand, so what is stale is the request: it says so, and to ask again.
  return failed(
    outcome.code === "stale" && outcome.message !== undefined
      ? `Not saved: ${outcome.message}.`
      : NOT_SAVED
  )
}

/** What a call that did not save comes to. `sent`: it carried the change, so it may have taken. */
async function notSaved(
  outcome: NotOk,
  value: GateAccessValue,
  sent: boolean
): Promise<AccessSave> {
  switch (outcome.kind) {
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
    case "invalid":
      return sent ? lookedUp(value, NO_ANSWER) : failed(NO_ANSWER)
    case "refused":
      return sent && outcome.status >= 500
        ? lookedUp(value, NOT_SAVED)
        : refusal(outcome, value.replaces)
  }
}

/** Signs exactly these rules with the passkey and puts them in force. */
async function openAccess(value: GateAccessValue): Promise<AccessSave> {
  const prepared = await callGate(
    `${ACCESS_PATH}/prepare`,
    validateGateAccessPrepared,
    { method: "POST", body: value }
  )
  if (prepared.kind !== "ok") return notSaved(prepared, value, false)
  const same = await checkSettingsPrepared(
    { ...prepared.value, settings: prepared.value.value },
    { target: "access-rules", settings: value }
  )
  if (!same)
    return failed("eido prepared another change, so nothing was signed.")
  const saved = await submitControl(
    prepared.value,
    `${ACCESS_PATH}/complete`,
    validateGateAccessView,
    () => ({ value }),
    "authorization"
  )
  if (saved.kind === "cancelled") return { status: "cancelled" }
  return saved.kind === "ok"
    ? { status: "saved", view: saved.value }
    : notSaved(saved, value, true)
}

/** Puts rules in force that only take access away. No passkey. */
async function closeAccess(value: GateAccessValue): Promise<AccessSave> {
  const saved = await callGate(`${ACCESS_PATH}/close`, validateGateAccessView, {
    method: "POST",
    body: value,
  })
  return saved.kind === "ok"
    ? { status: "saved", view: saved.value }
    : notSaved(saved, value, true)
}

/**
 * How many waiting changes these rules would let go of, asked before the press that closes. Nothing
 * is changed. Undefined when the gate does not say, as for rules that open something.
 */
export async function countDrops(
  value: GateAccessValue
): Promise<number | undefined> {
  const outcome = await callGate(
    `${ACCESS_PATH}/close/drops`,
    validateGateAccessDrops,
    { method: "POST", body: value }
  )
  return outcome.kind === "ok"
    ? outcome.value.drops.reduce((sum, { count }) => sum + count, 0)
    : undefined
}

/** The tools a signature over some rules switches on again, by name, or why that is not known. */
export type SwitchedOn =
  | { status: "ready"; tools: readonly string[] }
  | { status: "expired" }
  | { status: "error" }

/**
 * Which tools the owner had switched off come back when exactly these rules are signed, asked
 * before the press that signs. Nothing is changed.
 */
export async function loadSwitchedOn(
  value: GateAccessValue
): Promise<SwitchedOn> {
  const outcome = await callGate(
    `${ACCESS_PATH}/prepare/tools`,
    validateGateAccessSwitchedOn,
    { method: "POST", body: value }
  )
  if (outcome.kind === "ok")
    return { status: "ready", tools: outcome.value.tools }
  return { status: outcome.kind === "expired" ? "expired" : "error" }
}

export const saveAccess = (
  value: GateAccessValue,
  strength: AccessConfirm
): Promise<AccessSave> =>
  strength === "passkey" ? openAccess(value) : closeAccess(value)

/** Tells the gate not to suggest this again. Undefined when it was not recorded. */
export async function declineSuggestion(
  id: string
): Promise<GateAccessView | undefined> {
  const outcome = await callGate(
    `${ACCESS_PATH}/suggestions/decline`,
    validateGateAccessView,
    { method: "POST", body: { id } }
  )
  return outcome.kind === "ok" ? outcome.value : undefined
}

/** What the test bench came to. `busy`: the model on the Mac is not ready. */
export type AccessTry =
  | { status: "ready"; answer: AccessTryAnswer }
  | { status: "busy" }
  | { status: "expired" }
  | { status: "error" }

/** Runs the owner's text through the real models and rules on the Mac. Nothing of it is kept. */
export async function tryAccess(
  request: AccessTryRequest,
  signal: AbortSignal
): Promise<AccessTry> {
  try {
    const response = await tracedFetch("/api/core/access/try", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(request),
      signal,
    })
    if (response.status === 401) return { status: "expired" }
    if (response.status === 503) return { status: "busy" }
    if (!response.ok) return { status: "error" }
    const checked = validateAccessTryAnswer(await response.json())
    return checked.ok
      ? { status: "ready", answer: checked.value }
      : { status: "error" }
  } catch {
    return { status: "error" }
  }
}

const NOTICE_URL = "/api/core/password-notice"

async function readNotice(
  response: Promise<Response>
): Promise<PasswordNotice | undefined> {
  try {
    const answer = await response
    if (!answer.ok) return undefined
    const checked = validatePasswordNotice(await answer.json())
    return checked.ok ? checked.value : undefined
  } catch {
    return undefined
  }
}

/** Items that hold a password someone wrote down; undefined when that could not be read. */
export const loadPasswordNotice = (
  signal: AbortSignal
): Promise<PasswordNotice | undefined> =>
  readNotice(tracedFetch(NOTICE_URL, { cache: "no-store", signal }))

/** `seen` puts the notice away, `off` stops looking out for passwords, `on` starts again. */
export const answerPasswordNotice = (
  answer: PasswordNoticeAnswer["answer"]
): Promise<PasswordNotice | undefined> =>
  readNotice(
    tracedFetch(NOTICE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ answer }),
    })
  )
