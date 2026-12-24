import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ASSISTANT_TOOLS } from "../assistant/tools"
import {
  attachControlCheckpoint,
  MemoryControlStore,
} from "../control-checkpoint"
import { NOT_FOUND } from "../http"
import type { GateRequest } from "../http"
import { PHONE_ROUTES } from "../phone-routes"
import { controlHandler, dataPlaneHandler } from "../routes"
import type { GateState } from "../routes"
import { setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createCoreFacts } from "./core-facts"

// Which socket serves the doctor's facts and the guided setup, and which must not: core and the
// assistant read what strangers wrote, so they may neither see nor change how eido is set up.

const FACTS = [{ check: "vault.checkpoint", code: "keychain-locked" }]
const SETUP_ROUTES = PHONE_ROUTES.filter(({ path }) =>
  path.startsWith("/setup")
).map(({ method, path }) => [method, path] as const)

let s: Setup
let state: GateState
beforeEach(() => {
  s = setup()
  state = {
    db: s.db,
    policy: s.policy,
    facts: () => Promise.resolve(FACTS),
    coreFacts: createCoreFacts(),
  }
})
afterEach(() => {
  s.cleanup()
})

const request = (
  method: string,
  path: string,
  body: unknown = {}
): GateRequest => ({
  method,
  path,
  query: new URLSearchParams(),
  headers: { contentType: "application/json" },
  body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
})
const control = (r: GateRequest) =>
  controlHandler(
    () => state,
    () => new Date()
  )(r)
const dataPlane = (r: GateRequest) => dataPlaneHandler(() => state)(r)

describe("GET /health/facts on the control socket", () => {
  it("gives the facts to the doctor in Terminal", async () => {
    expect(await control(request("GET", "/health/facts"))).toEqual({
      status: 200,
      body: { facts: FACTS },
    })
  })

  it("answers while the checkpoint is denied", async () => {
    const store = new MemoryControlStore()
    store.locked = true
    const guard = attachControlCheckpoint(s.db, { store })
    try {
      expect((await control(request("GET", "/health/facts"))).body).toEqual({
        facts: FACTS,
      })
    } finally {
      guard.close()
    }
  })

  it("takes nothing there: core reports on its own socket", async () => {
    const reply = await control(request("POST", "/health/facts", { facts: [] }))
    expect(reply).toBe(NOT_FOUND)
  })
})

describe("the data plane", () => {
  it("takes core's facts and gives none back", async () => {
    const facts = [{ check: "gmail.sync", code: "failing" }]
    expect(
      (await dataPlane(request("POST", "/health/facts", { facts }))).status
    ).toBe(200)
    expect(state.coreFacts?.read()).toEqual(facts)
    expect(await dataPlane(request("GET", "/health/facts"))).toBe(NOT_FOUND)
  })
})

describe("the guided setup", () => {
  it("is on the phone listener alone, and changing a setting needs a passkey there", () => {
    expect(SETUP_ROUTES).toHaveLength(4)
    expect(
      PHONE_ROUTES.find(({ path }) => path === "/setup/settings")?.tier
    ).toBe("elevated")
  })

  it.each(SETUP_ROUTES)(
    "%s %s is served neither on core's socket nor on the control socket",
    async (method, path) => {
      expect(await dataPlane(request(method, path))).toBe(NOT_FOUND)
      expect(await control(request(method, path))).toBe(NOT_FOUND)
    }
  )

  it("has no tool of the assistant's", () => {
    expect(
      ASSISTANT_TOOLS.map(({ name }) => name).filter((name) =>
        /setup|setting|repair|facts/.test(name)
      )
    ).toEqual([])
  })
})
