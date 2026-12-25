import {
  composeSetup,
  FEATURES,
  newlyProved,
  settingFields,
  validateSetupRecordRequest,
  validateSetupRepairRequest,
  validateSetupSettingsRequest,
} from "@eido/schemas"
import type {
  Fact,
  GateAuditAction,
  GateSetup,
  SetupFeature,
  SetupSettingsRequest,
  StackSetup,
} from "@eido/schemas"
import { supervisorFailure } from "../admin-routes"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import {
  SupervisorRequestError,
  SupervisorUnavailableError,
} from "../supervisor-client"
import type { SupervisorClient } from "../supervisor-client"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

// The guided setup and the doctor on the phone listener (ADR 0025). The answer is composed here from
// what the stack supervisor knows of the Mac, what the gate knows and what core told the gate. The
// three changes are relayed to the supervisor, which checks them again: a ticked step, a setting
// that one of eido's own declarations names, and a repair that is safe to run twice. A repair starts
// parts of eido, as turning one on in the health card does, so it takes a fresh passkey as that does.

export type SetupPath =
  "/setup" | "/setup/records" | "/setup/settings" | "/setup/repairs"

const NO_FACTS = (): Promise<readonly Fact[]> => Promise.resolve([])

/** What the Mac says, or undefined while the supervisor does not answer or answers nonsense. */
async function macSetup(
  supervisor: SupervisorClient | undefined
): Promise<StackSetup | undefined> {
  try {
    return await supervisor?.setup()
  } catch (error) {
    // Anything but the supervisor's own failure is a bug and is thrown again.
    supervisorFailure(error)
    return undefined
  }
}

async function composed(
  state: PhoneState,
  mac: StackSetup,
  status: number
): Promise<Reply & { body: GateSetup }> {
  const facts = await (state.facts ?? NO_FACTS)()
  return { status, body: composeSetup(FEATURES, mac, facts) }
}

/**
 * Has the Mac write down the steps that the gate and core prove, which the supervisor cannot see. So
 * a step comes back when an update raises it, and one done once is not asked again when its check
 * says no later. Best effort: what was not written is written the next time.
 */
async function remember(
  supervisor: SupervisorClient,
  mac: StackSetup,
  facts: readonly Fact[]
): Promise<StackSetup> {
  let latest = mac
  try {
    for (const { step, version, state } of newlyProved(
      FEATURES,
      [...mac.facts, ...facts],
      mac.records,
      mac.install,
      new Date().toISOString()
    ))
      latest = await supervisor.recordSetup({ step, version, state })
  } catch (error) {
    // Anything but the supervisor's own failure is a bug and is thrown again.
    supervisorFailure(error)
  }
  return latest
}

async function page(state: PhoneState): Promise<Reply> {
  const { supervisor } = state
  const mac = await macSetup(supervisor)
  const facts = await (state.facts ?? NO_FACTS)()
  const known =
    supervisor === undefined || mac === undefined
      ? mac
      : await remember(supervisor, mac, facts)
  return { status: 200, body: composeSetup(FEATURES, known, facts) }
}

/**
 * Why these settings are not eido's to write, or undefined. A step or a fix has to name the key,
 * and where it fixes the value, only that value passes.
 */
export function settingsRefusal(
  set: SetupSettingsRequest["set"],
  features: readonly SetupFeature[] = FEATURES
): string | undefined {
  const fields = settingFields(features)
  if (new Set(set.map(({ key }) => key)).size !== set.length)
    return "a setting is listed twice"
  for (const { key, value } of set) {
    const named = fields.filter((field) => field.key === key)
    if (named.length === 0)
      return `${key} is not a setting eido can change here`
    if (
      !named.some((field) => field.value === undefined || field.value === value)
    )
      return `${key} does not take that value here`
    if (/[^\P{Cc}]/u.test(value)) return `${key} holds a control character`
  }
  return undefined
}

/** One row for each thing changed: which one, never the value. */
function audit(
  state: PhoneState,
  action: Extract<GateAuditAction, `setup.${string}`>,
  target: string
): void {
  append(state.db, {
    actor: "owner",
    action,
    target,
    detailHash: payloadHash({ action, target }),
  })
}

/**
 * Whether the Mac may have done what it was asked although no answer says so: the answer was lost, or
 * it is not one. A refusal, and a supervisor that was never reached, have changed nothing.
 */
const mayHaveRun = (error: unknown): boolean =>
  error instanceof SupervisorUnavailableError
    ? error.asked
    : error instanceof SupervisorRequestError &&
      (error.code === "bad_response" || error.code === "failed")

/** Has the Mac make a change, and writes the row also when its answer is lost. */
async function changed(
  work: () => Promise<StackSetup>,
  row: () => void
): Promise<StackSetup> {
  let mac: StackSetup
  try {
    mac = await work()
  } catch (error) {
    if (mayHaveRun(error)) row()
    throw error
  }
  row()
  return mac
}

/** Whether the step is done now, for all that the Mac, the gate and core say. */
const isDone = (setup: GateSetup, key: string): boolean =>
  setup.features.some(({ id, steps }) =>
    steps.some((step) => `${id}/${step.id}` === key && step.state === "done")
  )

export async function setupRoute(
  state: PhoneState,
  path: SetupPath,
  request: GateRequest
): Promise<Reply> {
  const { supervisor } = state
  if (path === "/setup") return page(state)
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (supervisor === undefined)
    return apiError(
      503,
      "supervisor_unavailable",
      "the stack supervisor is not answering"
    )
  try {
    switch (path) {
      case "/setup/records": {
        const checked = validateSetupRecordRequest(body.value)
        if (!checked.ok) return invalid("a setup record", checked.errors)
        if (checked.value.state === "skipped") {
          // Later is for a step that is open. Over one that is done it would hide what an update asks.
          const now = await composed(state, await supervisor.setup(), 200)
          if (isDone(now.body, checked.value.step)) return now
        }
        return await composed(
          state,
          await supervisor.recordSetup(checked.value),
          200
        )
      }
      case "/setup/settings": {
        const checked = validateSetupSettingsRequest(body.value)
        // The schema's own errors could quote a value.
        if (!checked.ok)
          return apiError(400, "invalid_request", "set must list settings")
        const refusal = settingsRefusal(checked.value.set)
        if (refusal !== undefined)
          return apiError(400, "invalid_request", refusal)
        const mac = await changed(
          () => supervisor.changeSettings(checked.value),
          () => {
            for (const { key } of checked.value.set)
              audit(state, "setup.setting.changed", key)
          }
        )
        return await composed(state, mac, 202)
      }
      case "/setup/repairs": {
        const checked = validateSetupRepairRequest(body.value)
        if (!checked.ok) return invalid("a repair", checked.errors)
        const mac = await changed(
          () => supervisor.repair(checked.value),
          () => audit(state, "setup.repair", checked.value.repair)
        )
        return await composed(state, mac, 202)
      }
    }
  } catch (error) {
    // Which value the Mac refused and why: the app puts it under the field the owner filled in.
    if (
      path === "/setup/settings" &&
      error instanceof SupervisorRequestError &&
      error.code === "invalid_body"
    )
      return apiError(400, "invalid_request", error.message)
    return supervisorFailure(error)
  }
}
