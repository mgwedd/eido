import {
  GateRequestError,
  GateUnavailableError,
  GateUnconfirmedError,
} from "@eido/gate"
import type { IntentClient } from "@eido/gate"
import type { GateProposeResult } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { MockedFunction } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import type { GateIntentProposal } from "@eido/schemas"

const PROPOSAL: GateIntentProposal = {
  intent: {
    kind: "email.archive",
    connector: "gmail",
    args: { messageIds: ["message-1"] },
  },
  origin: "reactive",
}
const RESULT: GateProposeResult = {
  id: "intent-1",
  tier: "approval",
  state: "pending",
}

let db: ReturnType<typeof openIndex>
let handle: ApiHandler
let propose: MockedFunction<IntentClient["propose"]>

beforeEach(() => {
  db = openIndex(":memory:")
  propose = vi.fn(() => Promise.resolve(RESULT))
  handle = createApiHandler({
    profile: createProfileStore(db, { audit: () => Promise.resolve() }),
    allowedHosts: ["core.test"],
    propose,
  })
})

afterEach(() => db.close())

function call(
  body: unknown,
  handler: ApiHandler = handle,
  method = "POST"
): Promise<Response> {
  return handler(
    new Request("http://core.test/intents", {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body),
    })
  )
}

describe("POST /intents", () => {
  test("validates the proposal and intent, then forwards it to the gate", async () => {
    const response = await call(PROPOSAL)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(RESULT)
    expect(propose).toHaveBeenCalledWith({
      ...PROPOSAL,
      waits: true,
      sensitivity: "sensitive",
    })
  })

  test("keeps the mark of a spoken proposal", async () => {
    await call({ ...PROPOSAL, spoken: true })
    expect(propose.mock.calls[0]?.[0]).toMatchObject({
      spoken: true,
      waits: true,
    })
  })

  test("a proposal the gate refuses is gate_refused, not a failure of core", async () => {
    propose.mockRejectedValue(
      new GateRequestError(422, "invalid_payload", "$.args.to: private words")
    )
    const response = await call(PROPOSAL)
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: {
        code: "gate_refused",
        message: "the gate refused the proposal",
      },
    })
  })

  test("a gate that cannot take proposals now is gate_unavailable", async () => {
    propose.mockRejectedValue(
      new GateRequestError(500, "unavailable", "locked")
    )
    const response = await call(PROPOSAL)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: "gate_unavailable" },
    })
  })

  test("a proposal whose answer was lost is unconfirmed", async () => {
    propose.mockRejectedValue(new GateUnconfirmedError("no answer"))
    const response = await call(PROPOSAL)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { code: "unconfirmed", message: "a change may have been made" },
    })
  })

  test("refuses a cross-site browser request before calling the gate", async () => {
    const response = await handle(
      new Request("http://core.test/intents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify(PROPOSAL),
      })
    )
    expect(response.status).toBe(403)
    expect(propose).not.toHaveBeenCalled()
  })

  test("refuses a request whose Origin host is not served", async () => {
    const response = await handle(
      new Request("http://core.test/intents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify(PROPOSAL),
      })
    )
    expect(response.status).toBe(403)
    expect(propose).not.toHaveBeenCalled()
  })

  test.each([
    ["an invalid proposal", { intent: {}, origin: "reactive", extra: true }],
    ["an invalid intent", { intent: { kind: "unknown" }, origin: "reactive" }],
    ["a non-reactive origin", { ...PROPOSAL, origin: "task" }],
  ])("rejects %s without calling the gate", async (_label, body) => {
    const response = await call(body)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { code: "invalid" } })
    expect(propose).not.toHaveBeenCalled()
  })

  test("answers only POST", async () => {
    const response = await call(undefined, handle, "GET")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
    expect(propose).not.toHaveBeenCalled()
  })

  test("is not served when no gate proposal client is configured", async () => {
    const bare = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
    })
    const response = await call(PROPOSAL, bare)
    expect(response.status).toBe(404)
  })

  test("sanitizes gate unavailability", async () => {
    propose.mockRejectedValue(new GateUnavailableError("socket /private/gate"))
    const response = await call(PROPOSAL)
    expect(response.status).toBe(503)
    const text = await response.text()
    expect(text).toBe(
      JSON.stringify({
        error: { code: "gate_unavailable", message: "gate unavailable" },
      })
    )
    expect(text).not.toContain("/private/gate")
  })
})
