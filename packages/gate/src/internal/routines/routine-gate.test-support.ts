import { validateGateApiError, validateGateProposeResult } from "@eido/schemas"
import type {
  GateProposeResult,
  GateRoutine,
  GateRoutineProposeRequest,
  GateRoutineStep,
  GateRoutineWhen,
} from "@eido/schemas"
import { guardedGate } from "../access/guarded.test-support"
import type { GuardedGate } from "../access/guarded.test-support"
import { pinManifest, prepareManifestPin } from "../connectors"
import type { GateRequest, Reply } from "../http"
import { transition } from "../intents"
import type { MailSender } from "../mail-senders"
import { loadPolicy } from "../policy"
import type { Policy } from "../policy"
import { dataPlaneHandler } from "../routes"
import type { GateState } from "../routes"
import { MAIL_OPS, manifest, THINGS_OPS, WEBAUTHN } from "../test-fixtures"
import { saveRoutines } from "./save"
import { routinesHash, routinesState } from "./table"

// A gate with a landlord to write to: made-up people, Gmail and Things pinned, one passkey.

export const GMAIL: MailSender = {
  connector: "gmail",
  address: "owner@example.com",
}

export const monthly = (day: number, time = "09:00"): GateRoutineWhen => ({
  type: "time",
  time,
  repeat: { every: "month", day, step: 1 },
  missed: "once",
})

export const daily = {
  type: "time",
  time: "09:00",
  repeat: { every: "week", days: [1, 2, 3, 4, 5, 6, 7], step: 1 },
  missed: "once",
} satisfies GateRoutineWhen

export const mailFromRowan = {
  type: "mail",
  answers: false,
  people: { name: "Rowan Hill", match: ["rowan@hill.example"] },
} satisfies GateRoutineWhen

export const rentEmail = {
  do: "email",
  account: "gmail",
  to: ["rowan@hill.example"],
  subject: "Rent for {month}",
  body: "Hello Rowan,\n\nThe rent for {month} goes out on {next 5}.",
} as const

export function routine(
  steps: GateRoutineStep[],
  more: Partial<GateRoutine> = {}
): GateRoutine {
  return {
    id: "rent-note",
    name: "Note to the landlord",
    on: true,
    when: monthly(1),
    steps,
    alert: false,
    ...more,
  }
}

export const rentNote = (more: Partial<GateRoutine> = {}): GateRoutine =>
  routine([{ ...rentEmail, to: [...rentEmail.to] }], more)

/** The body of a step that was proposed, or answered with again. */
export function resultOf(reply: Reply): GateProposeResult {
  const checked = validateGateProposeResult(reply.body)
  if (!checked.ok || reply.status >= 300) throw new Error(JSON.stringify(reply))
  return checked.value
}

/** The status and the code of a refusal. */
export function refusedAs(reply: Reply): [number, string] {
  const checked = validateGateApiError(reply.body)
  if (!checked.ok) throw new Error(JSON.stringify(reply))
  return [reply.status, checked.value.code]
}

export type RoutineGate = GuardedGate & {
  policy: Policy
  /** What the data plane's routes read; a test changes it. */
  state: Partial<GateState>
  /** The intents the gate was asked to run. */
  ran: string[]
  /** Saves this whole list in place of the one in force. */
  save: (routines: readonly GateRoutine[]) => Promise<void>
  /** One request to the data plane, as core sends it. */
  ask: (method: "GET" | "POST", path: string, body?: unknown) => Promise<Reply>
  propose: (
    routineId: string,
    request: GateRoutineProposeRequest
  ) => Promise<Reply>
}

export function routineGate(): RoutineGate {
  const guarded = guardedGate()
  for (const connector of [
    manifest("gmail", MAIL_OPS),
    manifest("things", THINGS_OPS),
  ])
    pinManifest(guarded.db, connector, "owner", {
      config: WEBAUTHN,
      request: guarded.sign(prepareManifestPin(guarded.db, connector)),
    })
  const { policy } = loadPolicy(guarded.db, {
    dataDir: "/nonexistent",
    ownerAddresses: ["owner@example.com"],
    allowedRoots: [],
  })
  const ran: string[] = []
  const state: Partial<GateState> = {
    mailSenders: () => Promise.resolve([GMAIL]),
  }
  const ask: RoutineGate["ask"] = async (method, path, body) => {
    const request: GateRequest = {
      method,
      path,
      query: new URLSearchParams(),
      headers: {},
      body: () =>
        Promise.resolve({ ok: true, text: JSON.stringify(body ?? {}) }),
    }
    const handler = dataPlaneHandler(
      () => ({ db: guarded.db, policy, ...state }),
      undefined,
      (id) => {
        ran.push(id)
        transition(guarded.db, id, "executed", "executor")
        return Promise.resolve({ ok: true, upstreamRef: null, result: {} })
      }
    )
    return handler(request)
  }
  // The guarded gate's `db` is read anew after a restart, so its getter is kept.
  return Object.assign(guarded, {
    policy,
    state,
    ran,
    save: (routines: readonly GateRoutine[]) =>
      saveRoutines(guarded.db, {
        routines,
        replaces: routinesHash(routinesState(guarded.db).routines),
      }),
    ask,
    propose: (routineId: string, request: GateRoutineProposeRequest) =>
      ask("POST", `/routines/${routineId}/propose`, request),
  })
}
