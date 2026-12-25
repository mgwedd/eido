import type { DatabaseSync } from "node:sqlite"
import {
  accessOffers,
  validateGateAccessCompletion,
  validateGateAccessSuggestionAnswer,
  validateGateAccessValue,
  validateGateControlNarrow,
} from "@eido/schemas"
import type {
  GateAccessDrops,
  GateAccessPrepared,
  GateAccessSwitchedOn,
  GateAccessView,
  GateControlNarrow,
} from "@eido/schemas"
import { stepRules } from "../decisions/step-rules"
import { fileRoots } from "../files/file-roots"
import { controlRefusal } from "../control-approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { inferenceRoutes } from "../inference/assignments"
import { messagesAllowlist } from "../messages/allowlist"
import { OpensAccess, OwnerTableInvalid, SettingStale } from "../owner-table"
import {
  anyListening,
  endsListening,
  stopAllListening,
} from "../assistant/listening"
import { allowedTools, offeredTools } from "../assistant/tools"
import { REMOTE_ASSISTANT } from "../decisions/places"
import { expireAllClosed, waitingSteps } from "../intents"
import { settleTokens } from "../pass/routes"
import type { PassRouteState } from "../pass/routes"
import { passSettings } from "../pass/settings"
import { invalid, jsonBody } from "../phone/shared"
import type { PhoneState } from "../phone/types"
import { settleLinks } from "../proton-drive/routes"
import type { DriveRouteState } from "../proton-drive/routes"
import { driveSettings } from "../proton-drive/settings"
import type { Clock } from "../sessions"
import { settingsTools } from "../settings-tools"
import {
  accessHash,
  accessState,
  accessTable,
  afterClosing,
  checkNewRules,
  closeAccess,
  offeredToNobody,
  partiesIn,
} from "./layers"
import type { AccessState } from "./layers"
import { oldAssistantAccess } from "./old-settings"
import { accessSuggestions, declineSuggestion } from "./suggestions"

// The phone listener's side of the access rules (ADR 0023). Opening anything is a signed policy.set
// ceremony over the whole new rules and the hash of the ones they replace. Closing needs only the
// session, here and for the other signed settings, so taking access away never waits for a passkey.

type AccessRouteState = Pick<
  PhoneState,
  "db" | "webAuthn" | "assistantSurfaces"
>

/** The tools that read the owner's mail, which the update to access rules closed for everyone. */
const READ_MAIL = { reply_tracking: "replies", ask_local: "questions" } as const

/** Which of them the owner had on before, and the assistant still cannot use. */
function stoppedByUpdate(
  db: DatabaseSync,
  state: AccessState
): GateAccessView["stopped"] {
  if (!state.verified) return undefined
  const had = new Set(
    oldAssistantAccess(db)
      .tools.filter((tool) => tool.enabled)
      .map((tool) => tool.name)
  )
  const offered = new Set(
    offeredTools(db, ["replies", "answers"], {
      party: REMOTE_ASSISTANT,
      access: () => state,
    }).map(({ tool }) => tool.name)
  )
  const stopped = Object.entries(READ_MAIL).flatMap(([name, what]) =>
    had.has(name) && !offered.has(name) ? [what] : []
  )
  return stopped.length === 0 ? undefined : stopped
}

function accessView(
  { db, assistantSurfaces }: AccessRouteState,
  now: number
): GateAccessView {
  const state = accessState(db)
  const { verified, chosen, layers, carried, off } = state
  const [signed, closed] = layers
  const rules = closed ?? signed
  if (rules === undefined) throw new Error("no access rules")
  const stopped = stoppedByUpdate(db, state)
  return {
    verified,
    chosen,
    rules,
    hash: accessHash(layers),
    suggestions: verified
      ? accessSuggestions(db, stepRules(db, state), now)
      : [],
    review:
      verified && accessOffers(rules, chosen, partiesIn([rules])).length > 0,
    ...(offeredToNobody(state, assistantSurfaces !== undefined)
      ? { nobody: true }
      : {}),
    ...(carried === undefined
      ? {}
      : {
          carried: [...carried].flatMap(([kind, act]) =>
            act === 0 ? [] : [{ kind, act }]
          ),
        }),
    ...(signed === undefined || closed === undefined ? {} : { signed }),
    waiting: waitingSteps(db),
    ...(stopped === undefined ? {} : { stopped }),
    ...(off === undefined ? {} : { off: [...off] }),
  }
}

const viewed = (state: AccessRouteState, now: Clock): Reply => ({
  status: 200,
  body: accessView(state, now().getTime()),
})

/** What a refused change answers. Anything the owner cannot act on is only "unavailable". */
function refusal(error: unknown): Reply {
  if (error instanceof OwnerTableInvalid)
    return apiError(400, "invalid_request", error.message.slice(0, 300))
  if (error instanceof SettingStale)
    return apiError(409, "stale", error.message)
  if (error instanceof OpensAccess)
    return apiError(409, "opens_access", error.message)
  return apiError(503, "unavailable", "the stored settings cannot be verified")
}

/** `GET /access`: the rules in force, and what eido suggests. */
export function getAccess(state: AccessRouteState, now: Clock): Reply {
  return viewed(state, now)
}

/** `POST /access/prepare`: the ceremony over exactly these rules and what they replace. */
export async function prepareAccessRoute(
  request: GateRequest,
  state: AccessRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateAccessValue(parsed.value)
  if (!checked.ok) return invalid("access rules", checked.errors)
  try {
    checkNewRules(state.db, checked.value)
    const prepared = accessTable.prepare(state.db, checked.value)
    const body: GateAccessPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "access-rules",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      value: checked.value,
    }
    return { status: 200, body }
  } catch (error) {
    return refusal(error)
  }
}

const ends = (
  before: AccessState["layers"],
  after: AccessState["layers"]
): boolean => endsListening(before, after, partiesIn([...before, ...after]))

/**
 * `POST /access/prepare/tools`: the tools the owner had switched off before there were rules, and
 * that signing exactly these would give the assistant again. Changes nothing. The rules answer as
 * they do for what is on offer, so an app that is not connected yet counts too: its tools would come
 * with it later, with no other question asked.
 */
export async function switchedOnRoute(
  request: GateRequest,
  state: Pick<AccessRouteState, "db">
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateAccessValue(parsed.value)
  if (!checked.ok) return invalid("access rules", checked.errors)
  const { rules } = checked.value
  try {
    checkNewRules(state.db, checked.value)
    const { off } = accessState(state.db)
    const body: GateAccessSwitchedOn = {
      tools: allowedTools({
        party: REMOTE_ASSISTANT,
        access: () => ({ layers: [rules] }),
      }).flatMap(({ tool }) => (off?.has(tool.name) === true ? tool.name : [])),
    }
    return { status: 200, body }
  } catch (error) {
    return refusal(error)
  }
}

/**
 * `POST /access/complete`: stores the rules only inside a verified, single-use passkey assertion
 * over exactly them, and only while they still replace the rules in force.
 */
export async function completeAccessRoute(
  request: GateRequest,
  state: AccessRouteState,
  now: Clock
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateAccessCompletion(parsed.value)
  if (!checked.ok) return invalid("signed access rules", checked.errors)
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  const before = accessState(state.db)
  try {
    accessTable.set(state.db, checked.value.value, {
      config: state.webAuthn,
      request: checked.value.authorization,
    })
  } catch (error) {
    return error instanceof OwnerTableInvalid || error instanceof SettingStale
      ? refusal(error)
      : controlRefusal(
          error,
          apiError(409, "already_decided", "the access rules were refused")
        )
  }
  // After rules that did not verify, nobody can say whether these give less, so what was heard ends.
  if (
    (!before.verified || ends(before.layers, accessState(state.db).layers)) &&
    anyListening(state.db, now().getTime())
  )
    stopAllListening(state.db)
  // What waits and may no longer be done is let go now, not when someone next opens it.
  expireAllClosed(state.db)
  return viewed(state, now)
}

/** `POST /access/close`: puts rules in force that only take access away. No passkey. */
export async function closeAccessRoute(
  request: GateRequest,
  state: AccessRouteState,
  now: Clock
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    // First, so that nothing is heard any more by the time the rules say so. Under rules that do not
    // verify nothing is heard, and closing is refused below.
    const { verified, layers } = accessState(state.db)
    if (
      verified &&
      ends(layers, afterClosing(state.db, parsed.value).layers) &&
      anyListening(state.db, now().getTime())
    )
      stopAllListening(state.db)
    closeAccess(state.db, parsed.value)
  } catch (error) {
    return refusal(error)
  }
  expireAllClosed(state.db)
  return viewed(state, now)
}

/** `POST /access/close/drops`: the waiting steps that closing would let go of. Changes nothing. */
export async function closeDropsRoute(
  request: GateRequest,
  state: AccessRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    const after = stepRules(state.db, afterClosing(state.db, parsed.value))
    const body: GateAccessDrops = { drops: waitingSteps(state.db, after) }
    return { status: 200, body }
  } catch (error) {
    return refusal(error)
  }
}

/** `POST /access/suggestions/decline`: the suggestion is not offered again. */
export async function declineSuggestionRoute(
  request: GateRequest,
  state: AccessRouteState,
  now: Clock
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateAccessSuggestionAnswer(parsed.value)
  if (!checked.ok) return invalid("a suggestion", checked.errors)
  if (
    !declineSuggestion(
      state.db,
      stepRules(state.db),
      checked.value.id,
      now().getTime()
    )
  )
    return apiError(404, "not_found", "eido does not suggest that now")
  return viewed(state, now)
}

function narrow(db: DatabaseSync, change: GateControlNarrow): void {
  switch (change.target) {
    case "file-roots":
      return void fileRoots.narrow(db, change.value)
    case "messages-conversations":
      return void messagesAllowlist.narrow(db, change.value)
    case "inference-routes":
      return void inferenceRoutes.narrow(db, change.value, change.replaces)
    case "settings-tools":
      return void settingsTools.narrow(db, change.value, change.replaces)
    case "proton-drive":
      return void driveSettings.narrow(db, change.value, change.replaces)
    case "proton-pass":
      return void passSettings.narrow(db, change.value, change.replaces)
  }
}

/** `POST /control/narrow`: takes something away from another signed setting. No passkey. */
export async function narrowRoute(
  request: GateRequest,
  state: AccessRouteState & DriveRouteState & PassRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateControlNarrow(parsed.value)
  if (!checked.ok) return invalid("a smaller setting", checked.errors)
  const change = checked.value
  try {
    narrow(state.db, change)
  } catch (error) {
    return refusal(error)
  }
  // The setting is closed from here on. What it no longer needs leaves the vault as well.
  try {
    if (change.target === "proton-drive") await settleLinks(state, change.value)
    if (change.target === "proton-pass") await settleTokens(state, change.value)
  } catch {
    return apiError(503, "unavailable", "the vault did not take the change")
  }
  return { status: 200, body: change }
}
