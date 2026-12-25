import {
  BRIEF_ROUTINE,
  validateGatePendingIntentList,
  validateGatePrepareApproval,
  validateGateRoutinesView,
} from "@eido/schemas"
import type { GateRoutine, GateRoutinesView } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Reply } from "../http"
import { phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import { SESSION_COOKIE, startSession } from "../sessions"
import { sample, WEBAUTHN } from "../test-fixtures"
import {
  refusedAs,
  rentNote,
  resultOf,
  routine,
  routineGate,
} from "./routine-gate.test-support"
import type { RoutineGate } from "./routine-gate.test-support"
import { contentOf, suggest } from "./suggestions"

// The routes as the phone reaches them, with a session and no passkey.

const HOST = "gate.example.invalid"
const NOW = new Date("2027-02-01T14:00:00.000Z")

let gate: RoutineGate
let cookie: string
let extra: Partial<PhoneState>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  gate = routineGate()
  extra = {}
  const { token } = startSession(gate.db, gate.credentialId, NOW)
  cookie = `${SESSION_COOKIE}=${token}`
})
afterEach(() => {
  gate.cleanup()
  vi.useRealTimers()
})

async function call(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers: { cookie?: string } = { cookie }
): Promise<Reply> {
  const handler = phoneHandler({
    gate: () => ({
      db: gate.db,
      policy: gate.policy,
      webAuthn: WEBAUTHN,
      ...extra,
    }),
    allowedHosts: [HOST],
    basePath: "",
    now: () => new Date(),
  })
  return handler({
    method,
    path,
    query: new URLSearchParams(),
    headers: { host: HOST, contentType: "application/json", ...headers },
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(body ?? {}) }),
  })
}

function viewOf(reply: Reply): GateRoutinesView {
  const checked = validateGateRoutinesView(reply.body)
  if (!checked.ok) throw new Error(JSON.stringify(reply))
  return checked.value
}
const view = async () => viewOf(await call("GET", "/routines"))

const save = (routines: readonly GateRoutine[], replaces: string) =>
  call("POST", "/routines/save", { routines, replaces })

it.each([
  ["GET", "/routines"],
  ["POST", "/routines/save"],
  ["POST", "/routines/suggestions/decline"],
] as const)("%s %s needs a session", async (method, path) => {
  expect(refusedAs(await call(method, path, {}, {}))).toEqual([
    401,
    "unauthenticated",
  ])
})

describe("the routine routes", () => {
  it("show the brief at first, then what the owner saved, and what became of it", async () => {
    const first = await view()
    expect(first).toMatchObject({
      verified: true,
      routines: [{ routine: BRIEF_ROUTINE }],
      suggested: [],
      proposals: [],
    })
    const saved = viewOf(await save([BRIEF_ROUTINE, rentNote()], first.hash))
    expect(saved.routines.map(({ routine: own }) => own)).toEqual([
      BRIEF_ROUTINE,
      rentNote(),
    ])
    expect(saved.hash).not.toBe(first.hash)
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: "2027-02-01", step: 0 })
    )
    expect((await view()).proposals).toEqual([
      {
        routineId: "rent-note",
        slot: "2027-02-01",
        step: 0,
        intentId: id,
        kind: "email.send",
        state: "pending",
        at: NOW.toISOString(),
      },
    ])
  })

  it("save, pause, resume and delete with the session alone", async () => {
    let { hash } = await view()
    for (const next of [
      [rentNote()],
      [rentNote({ on: false })],
      [rentNote({ alert: true })],
      [],
    ]) {
      const saved = viewOf(await save(next, hash))
      expect(saved.routines.map((held) => held.routine)).toEqual(next)
      ;({ hash } = saved)
    }
  })

  it("refuse a change made from a list that was replaced since", async () => {
    const first = await view()
    viewOf(await save([rentNote()], first.hash))
    expect(refusedAs(await save([], first.hash))).toEqual([409, "stale"])
  })

  it("say in plain words what is wrong with a list, and store nothing", async () => {
    const { hash } = await view()
    const answer = async (own: GateRoutine) => (await save([own], hash)).body
    expect(await answer(routine([{ do: "todo", title: "Pay\u202E" }]))).toEqual(
      {
        code: "invalid_request",
        message:
          "Note to the landlord: the title holds a tab, a control character or an invisible one; use plain text",
      }
    )
    expect(
      await answer(
        routine([
          {
            do: "email",
            account: "gmail",
            to: ["rowan@hill.example"],
            subject: "=?utf-8?q?Rent?=",
            body: "Hello",
          },
        ])
      )
    ).toEqual({
      code: "invalid_request",
      message:
        "Note to the landlord: Gmail would not send this email exactly as written; use simpler characters or shorter lines",
    })
    expect((await view()).hash).toBe(hash)
    for (const path of ["save", "suggestions/decline"])
      expect(refusedAs(await call("POST", `/routines/${path}`, []))).toEqual([
        400,
        "invalid_request",
      ])
  })

  it("say so when the list does not verify, and take a new one", async () => {
    viewOf(await save([rentNote()], (await view()).hash))
    gate.db.exec("UPDATE control_narrowed SET payload_json = '{}'")
    const broken = await view()
    expect(broken).toMatchObject({
      verified: false,
      routines: [{ routine: BRIEF_ROUTINE }],
    })
    expect(viewOf(await save([rentNote()], broken.hash))).toMatchObject({
      verified: true,
      routines: [{ routine: rentNote() }],
    })
  })
})

describe("the suggestions on the routes", () => {
  const suggested = async () => {
    suggest(gate.db, "claude", contentOf(rentNote()), Date.now(), new Set())
    const [first] = (await view()).suggested
    if (first === undefined) throw new Error("nothing suggested")
    return first
  }

  it("go away when declined, once", async () => {
    const { id } = await suggested()
    expect(
      viewOf(await call("POST", "/routines/suggestions/decline", { id }))
    ).toMatchObject({ suggested: [], routines: [{ routine: BRIEF_ROUTINE }] })
    expect(
      refusedAs(await call("POST", "/routines/suggestions/decline", { id }))
    ).toEqual([404, "not_found"])
  })

  it("are in force once the owner saved them, changed or not, and wait no more", async () => {
    const { routine: own } = await suggested()
    const before = await view()
    expect(before.routines.map((held) => held.routine)).toEqual([BRIEF_ROUTINE])
    const saved = viewOf(
      await save([BRIEF_ROUTINE, { ...own, name: "Rent" }], before.hash)
    )
    expect(saved.suggested).toEqual([])
    expect(saved.routines.map((held) => held.routine.name)).toEqual([
      "Morning brief",
      "Rent",
    ])
  })
})

describe("an approval of a routine's change", () => {
  it("names the routine in the list and on the card, and no other approval does", async () => {
    viewOf(await save([rentNote()], (await view()).hash))
    const { id } = resultOf(
      await gate.propose("rent-note", { slot: "2027-02-01", step: 0 })
    )
    const other = resultOf(
      await gate.ask("POST", "/intents", {
        intent: { ...sample("email.send"), connector: "gmail" },
        origin: "reactive",
      })
    ).id
    const list = validateGatePendingIntentList(
      (await call("GET", "/approvals")).body
    )
    if (!list.ok) throw new Error(list.errors.join("; "))
    const NAMED = { id: "rent-note", name: "Note to the landlord" }
    expect(
      list.value.intents.map((intent) => [intent.id, intent.routine])
    ).toEqual([
      [id, NAMED],
      [other, undefined],
    ])
    const cardOf = async (intentId: string) => {
      const card = validateGatePrepareApproval(
        (await call("POST", `/approvals/${intentId}/nonce`)).body
      )
      if (!card.ok) throw new Error(card.errors.join("; "))
      return card.value.routine
    }
    expect(await cardOf(id)).toEqual(NAMED)
    expect(await cardOf(other)).toBe(undefined)
  })
})
