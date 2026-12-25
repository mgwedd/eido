// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch and passkey stubs return promises */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkToolsPrepared,
  outcomeMessage,
  signedOnCard,
  signInferenceRoutes,
  signProposal,
  signToolLimits,
} from "@/lib/ask-settings"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  movedRoutes,
  routesAnswered,
  settingsAnswered,
  toolLimits,
  toolLimitsPrepared,
} from "./fixtures/ask"
import { routesPrepared } from "./fixtures/inference"

const prepared = toolLimitsPrepared

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

/** Answers prepare with `prepare` and complete with `complete`; records each call. */
function stubGate(prepare: Response, complete: Response = json(200, {})) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        url,
        body: JSON.parse(typeof init.body === "string" ? init.body : "null"),
      })
      return url.endsWith("/prepare") ? prepare : complete
    })
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("checkToolsPrepared", () => {
  it("accepts the proposed table in any key order", async () => {
    expect(await checkToolsPrepared(prepared, toolLimits)).toBe(true)
  })

  it("refuses a table other than the one proposed", async () => {
    expect(
      await checkToolsPrepared(prepared, {
        tools: [{ name: "settings_read", enabled: true, approval: "none" }],
      })
    ).toBe(false)
  })

  it("refuses a payloadHash that is not over the table", async () => {
    expect(
      await checkToolsPrepared(
        { ...prepared, payloadHash: "0".repeat(64) },
        toolLimits
      )
    ).toBe(false)
  })

  it("refuses a challenge that is not over these values", async () => {
    expect(
      await checkToolsPrepared(
        { ...prepared, challenge: "A".repeat(43) },
        toolLimits
      )
    ).toBe(false)
  })
})

describe("signToolLimits", () => {
  it("prepares the table, signs the checked challenge and sends the table with the authorization", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(json(200, prepared), json(200, { saved: true }))
    expect(await signToolLimits(toolLimits)).toEqual({ status: "saved" })
    expect(get).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      { url: "/api/gate/permissions/tools/prepare", body: toolLimits },
      {
        url: "/api/gate/permissions/tools/complete",
        body: {
          table: prepared.table,
          authorization: {
            id: "ctl-7",
            nonce: "N".repeat(43),
            assertion: FAKE_ASSERTION,
          },
        },
      },
    ])
  })

  it("signs nothing when the gate prepared another table", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, {
        ...prepared,
        table: {
          tools: [{ name: "settings_read", enabled: true, approval: "none" }],
        },
      })
    )
    expect(await signToolLimits(toolLimits)).toEqual({ status: "mismatch" })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("is cancelled and sends nothing when the passkey prompt fails", async () => {
    stubPasskey(async () => {
      throw new DOMException("cancelled", "NotAllowedError")
    })
    const calls = stubGate(json(200, prepared))
    expect(await signToolLimits(toolLimits)).toEqual({ status: "cancelled" })
    expect(calls).toHaveLength(1)
  })

  it.each([
    ["an ended session", json(401, {}), { status: "expired" }],
    [
      "a step-up",
      json(403, { code: "step_up_required", message: "step up" }),
      { status: "expired" },
    ],
    [
      "a refusal with the gate's message",
      json(400, { code: "invalid_request", message: "invalid tool limits" }),
      { status: "refused", message: "invalid tool limits" },
    ],
    ["a refusal without a message", json(500, "x"), { status: "refused" }],
    [
      "an answer outside the schema",
      json(200, { id: 1 }),
      { status: "refused" },
    ],
  ])("maps %s at prepare", async (_name, reply, outcome) => {
    stubGate(reply)
    expect(await signToolLimits(toolLimits)).toEqual(outcome)
  })

  it("is unreachable when the gate does not answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network")
      })
    )
    expect(await signToolLimits(toolLimits)).toEqual({ status: "unreachable" })
  })

  it("is refused when the gate rejects the signed table as a replay", async () => {
    stubPasskey(async () => new FakeCredential())
    stubGate(
      json(200, prepared),
      json(409, {
        code: "already_decided",
        message: "the tool limits approval was refused",
      })
    )
    expect(await signToolLimits(toolLimits)).toEqual({
      status: "refused",
      message: "the tool limits approval was refused",
    })
  })
})

describe("signInferenceRoutes", () => {
  it("prepares the bucket list, signs the checked challenge and sends the prepared list with the authorization", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const prepared = routesPrepared(movedRoutes)
    const calls = stubGate(json(200, prepared), json(200, { saved: true }))
    expect(await signInferenceRoutes(movedRoutes)).toEqual({ status: "saved" })
    expect(get).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      { url: "/api/gate/inference/routes/prepare", body: movedRoutes },
      {
        url: "/api/gate/inference/routes/complete",
        body: {
          routes: movedRoutes,
          authorization: {
            id: "routes-1",
            nonce: "R".repeat(43),
            assertion: FAKE_ASSERTION,
          },
        },
      },
    ])
  })

  it("signs nothing when the gate prepared another list", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(json(200, routesPrepared({ buckets: [] })))
    expect(await signInferenceRoutes(movedRoutes)).toEqual({
      status: "mismatch",
    })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("passes on the gate's refusal of a kind that may not leave the Mac", async () => {
    stubGate(
      json(400, {
        code: "invalid_request",
        message: "ask.answer may not run on a vendor",
      })
    )
    expect(await signInferenceRoutes(movedRoutes)).toEqual({
      status: "refused",
      message: "ask.answer may not run on a vendor",
    })
  })
})

describe("signProposal", () => {
  it("runs the inference routes ceremony for an inference route card", async () => {
    stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, routesPrepared(movedRoutes)),
      json(200, { saved: true })
    )
    const ceremony = routesAnswered.proposals?.[0]?.ceremony
    if (ceremony === undefined || !signedOnCard(ceremony))
      throw new Error("expected a card ceremony")
    expect(await signProposal(ceremony, "passkey")).toEqual({ status: "saved" })
    expect(calls.map((call) => call.url)).toEqual([
      "/api/gate/inference/routes/prepare",
      "/api/gate/inference/routes/complete",
    ])
  })

  it("runs the tool limits ceremony for a tool-limit card", async () => {
    stubPasskey(async () => new FakeCredential())
    const calls = stubGate(json(200, prepared), json(200, { saved: true }))
    const ceremony = settingsAnswered.proposals?.[0]?.ceremony
    if (ceremony === undefined || !signedOnCard(ceremony))
      throw new Error("expected a card ceremony")
    expect(await signProposal(ceremony, "passkey")).toEqual({ status: "saved" })
    expect(calls.map((call) => call.url)).toEqual([
      "/api/gate/permissions/tools/prepare",
      "/api/gate/permissions/tools/complete",
    ])
  })

  it("stores a tool limit that only tightens on a tap, with no ceremony", async () => {
    const calls = stubGate(json(200, {}))
    const ceremony = settingsAnswered.proposals?.[0]?.ceremony
    if (ceremony === undefined || !signedOnCard(ceremony))
      throw new Error("expected a card ceremony")
    expect(await signProposal(ceremony, "tap")).toEqual({ status: "closed" })
    expect(calls.map((call) => call.url)).toEqual(["/api/gate/control/narrow"])
  })

  it("asks for the passkey after all when the gate says a route opens something", async () => {
    stubGate(
      json(200, {}),
      json(409, { code: "unknown", message: "it opens something" })
    )
    const ceremony = routesAnswered.proposals?.[0]?.ceremony
    if (ceremony === undefined || !signedOnCard(ceremony))
      throw new Error("expected a card ceremony")
    expect(await signProposal(ceremony, "tap")).toEqual({ status: "opens" })
  })

  it("leaves folder and re-pin ceremonies to the pages that run them", () => {
    expect(
      [
        ...(settingsAnswered.proposals ?? []),
        ...(routesAnswered.proposals ?? []),
      ].map((proposal) => signedOnCard(proposal.ceremony))
    ).toEqual([true, false, true, false])
  })
})

describe("outcomeMessage", () => {
  it.each([
    [{ status: "saved" }, "status", "Signed and saved."],
    [
      { status: "cancelled" },
      "status",
      "The passkey prompt was cancelled. Nothing changed.",
    ],
    [
      { status: "mismatch" },
      "alert",
      "The gate prepared a different change. Nothing was signed.",
    ],
    [
      { status: "expired" },
      "alert",
      "Your session ended. Sign in again, then retry.",
    ],
    [
      { status: "unreachable" },
      "alert",
      "The gate did not answer. Nothing changed.",
    ],
    [
      { status: "refused" },
      "alert",
      "The gate refused the change. Nothing changed.",
    ],
    [{ status: "refused", message: "no" }, "alert", "no"],
  ] as const)("says %j", (outcome, role, text) => {
    expect(outcomeMessage(outcome)).toEqual({ role, text })
  })
})
