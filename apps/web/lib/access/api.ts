import {
  validateAccessTryAnswer,
  validateGateAccessPrepared,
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
import { submitControl } from "@/lib/admin/control"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import {
  checkSettingsPrepared,
  loadView,
  type ViewLoad,
} from "@/lib/owner-settings"
import { tracedFetch } from "@/lib/traced-fetch"

// The access editor's side of the gate and core routes (ADR 0023). Opening is a signed policy.set
// ceremony over the whole rules and the hash of the ones they replace, prepared by the gate and
// checked on this device before the passkey is asked for. Closing is one request.

const ACCESS_PATH = "/access"

export const loadAccess = (
  signal?: AbortSignal
): Promise<ViewLoad<GateAccessView>> =>
  loadView(ACCESS_PATH, validateGateAccessView, signal)

/** What saving came to. */
export type AccessSave =
  | { status: "saved"; view: GateAccessView }
  /** The rules changed since they were opened: these are the ones in force now. */
  | { status: "stale"; view: GateAccessView }
  /** The gate says it opens something, so it takes the passkey after all. */
  | { status: "opens" }
  | { status: "cancelled" }
  | { status: "expired" }
  | { status: "failed"; message: string }

const failed = (message: string): AccessSave => ({ status: "failed", message })

/** What a call that did not save comes to. A 409 is told apart by reading the rules again. */
async function notSaved(
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>,
  replaces: string
): Promise<AccessSave> {
  switch (outcome.kind) {
    case "expired":
    case "step-up":
      return { status: "expired" }
    case "unreachable":
      return failed("Eido on your Mac did not answer. Nothing changed.")
    case "invalid":
      return failed("The answer was not understood. Reload to see the rules.")
    case "refused": {
      if (outcome.status !== 409)
        return failed(
          outcome.message === undefined
            ? "Not saved. Nothing changed."
            : `Not saved: ${outcome.message}.`
        )
      const now = await loadAccess()
      if (now.status === "expired") return { status: "expired" }
      if (now.status !== "ready") return failed("Not saved. Nothing changed.")
      return now.view.hash === replaces
        ? { status: "opens" }
        : { status: "stale", view: now.view }
    }
  }
}

/** Signs exactly these rules with the passkey and puts them in force. */
async function openAccess(value: GateAccessValue): Promise<AccessSave> {
  const prepared = await callGate(
    `${ACCESS_PATH}/prepare`,
    validateGateAccessPrepared,
    { method: "POST", body: value }
  )
  if (prepared.kind !== "ok") return notSaved(prepared, value.replaces)
  const same = await checkSettingsPrepared(
    { ...prepared.value, settings: prepared.value.value },
    { target: "access-rules", settings: value }
  )
  if (!same)
    return failed("Eido prepared another change, so nothing was signed.")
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
    : notSaved(saved, value.replaces)
}

/** Puts rules in force that only take access away. No passkey. */
async function closeAccess(value: GateAccessValue): Promise<AccessSave> {
  const saved = await callGate(`${ACCESS_PATH}/close`, validateGateAccessView, {
    method: "POST",
    body: value,
  })
  return saved.kind === "ok"
    ? { status: "saved", view: saved.value }
    : notSaved(saved, value.replaces)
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
