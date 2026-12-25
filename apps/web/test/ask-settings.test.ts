// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch and passkey stubs return promises */
import type { CoreApiAskResponse } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkToolsPrepared,
  outcomeMessage,
  signedOnCard,
  signInferenceRoutes,
  signProposal,
  signToolLimits,
  type CardCeremony,
} from "@/lib/ask-settings"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  movedRoutes,
  routesAnswered,
  routesInForce,
  settingsAnswered,
  toolLimits,
  toolLimitsPrepared,
  toolsInForce,
} from "./fixtures/ask"
import { routesPrepared } from "./fixtures/inference"
import { settingHash } from "./owner-gate"

const prepared = toolLimitsPrepared
const TOOLS_HASH = settingHash(toolsInForce)
const ROUTES_HASH = settingHash(routesInForce)

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

/** Answers prepare with `prepare`, complete with `complete` and a read with `inForce`; records each call. */
function stubGate(
  prepare: Response,
  complete: Response = json(200, {}),
  inForce: unknown = {}
) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "GET") {
        calls.push({ url, body: null })
        return json(200, inForce)
      }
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
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual({
      status: "saved",
    })
    expect(get).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      {
        url: "/api/gate/permissions/tools/prepare",
        body: { table: toolLimits, replaces: TOOLS_HASH },
      },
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
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual({
      status: "mismatch",
    })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("is cancelled and sends nothing when the passkey prompt fails", async () => {
    stubPasskey(async () => {
      throw new DOMException("cancelled", "NotAllowedError")
    })
    const calls = stubGate(json(200, prepared))
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual({
      status: "cancelled",
    })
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
      "another table in force",
      json(409, { code: "stale", message: "the tool limits changed" }),
      { status: "stale" },
    ],
    [
      "an answer outside the schema",
      json(200, { id: 1 }),
      { status: "refused" },
    ],
  ])("maps %s at prepare", async (_name, reply, outcome) => {
    stubGate(reply)
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual(outcome)
  })

  it("is unreachable when the gate does not answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network")
      })
    )
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual({
      status: "unreachable",
    })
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
    expect(await signToolLimits(toolLimits, TOOLS_HASH)).toEqual({
      status: "refused",
      message: "the tool limits approval was refused",
    })
  })

  it("can be tried again when it waited too long to be signed", async () => {
    stubPasskey(async () => new FakeCredential())
    stubGate(
      json(200, prepared),
      json(409, { code: "stale", message: "ask for it again" })
    )
    const outcome = await signToolLimits(toolLimits, TOOLS_HASH)
    expect(outcome).toEqual({ status: "late" })
    expect(outcomeMessage(outcome)).toEqual({
      role: "alert",
      text: "This waited too long, or it changed since. Nothing was saved. Try again.",
    })
  })
})

describe("signInferenceRoutes", () => {
  it("prepares the bucket list, signs the checked challenge and sends the prepared list with the authorization", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const prepared = routesPrepared(movedRoutes)
    const calls = stubGate(json(200, prepared), json(200, { saved: true }))
    expect(await signInferenceRoutes(movedRoutes, ROUTES_HASH)).toEqual({
      status: "saved",
    })
    expect(get).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      {
        url: "/api/gate/inference/routes/prepare",
        body: { routes: movedRoutes, replaces: ROUTES_HASH },
      },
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
    expect(await signInferenceRoutes(movedRoutes, ROUTES_HASH)).toEqual({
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
    expect(await signInferenceRoutes(movedRoutes, ROUTES_HASH)).toEqual({
      status: "refused",
      message: "ask.answer may not run on a vendor",
    })
  })
})

/** The ceremony of the answer's first card. */
function ceremonyOf({ proposals }: CoreApiAskResponse): CardCeremony {
  const ceremony = proposals?.[0]?.ceremony
  if (ceremony === undefined || !signedOnCard(ceremony))
    throw new Error("expected a card ceremony")
  return ceremony
}

describe("signProposal", () => {
  it("runs the inference routes ceremony for an inference route card", async () => {
    stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, routesPrepared(movedRoutes)),
      json(200, { saved: true }),
      routesInForce
    )
    expect(await signProposal(ceremonyOf(routesAnswered), "passkey")).toEqual({
      status: "saved",
    })
    expect(calls.map((call) => call.url)).toEqual([
      "/api/gate/inference/routes",
      "/api/gate/inference/routes/prepare",
      "/api/gate/inference/routes/complete",
    ])
  })

  it("runs the tool limits ceremony for a tool-limit card", async () => {
    stubPasskey(async () => new FakeCredential())
    const calls = stubGate(
      json(200, prepared),
      json(200, { saved: true }),
      toolsInForce
    )
    expect(await signProposal(ceremonyOf(settingsAnswered), "passkey")).toEqual(
      { status: "saved" }
    )
    expect(calls.map((call) => call.url)).toEqual([
      "/api/gate/permissions/tools",
      "/api/gate/permissions/tools/prepare",
      "/api/gate/permissions/tools/complete",
    ])
  })

  it("stores a tool limit that only tightens on a tap, with no ceremony", async () => {
    const calls = stubGate(json(200, {}), json(200, {}), toolsInForce)
    expect(await signProposal(ceremonyOf(settingsAnswered), "tap")).toEqual({
      status: "closed",
    })
    expect(calls).toEqual([
      { url: "/api/gate/permissions/tools", body: null },
      {
        url: "/api/gate/control/narrow",
        body: {
          target: "settings-tools",
          value: toolLimits,
          replaces: TOOLS_HASH,
        },
      },
    ])
  })

  it("asks for the passkey after all when the gate says a route opens something", async () => {
    stubGate(
      json(200, {}),
      json(409, { code: "opens_access", message: "it opens something" }),
      routesInForce
    )
    expect(await signProposal(ceremonyOf(routesAnswered), "tap")).toEqual({
      status: "opens",
    })
  })

  it.each([
    ["the passkey", "passkey"],
    ["a tap", "tap"],
  ] as const)(
    "sends nothing with %s once another list is in force",
    async (_name, strength) => {
      const get = stubPasskey(async () => new FakeCredential())
      const calls = stubGate(json(200, {}), json(200, {}), { buckets: [] })
      expect(await signProposal(ceremonyOf(routesAnswered), strength)).toEqual({
        status: "stale",
      })
      expect(get).not.toHaveBeenCalled()
      expect(calls.map((call) => call.url)).toEqual([
        "/api/gate/inference/routes",
      ])
    }
  )

  it("sends nothing when the setting in force cannot be read", async () => {
    const get = stubPasskey(async () => new FakeCredential())
    const calls = stubGate(json(200, {}), json(200, {}), { odd: true })
    expect(await signProposal(ceremonyOf(settingsAnswered), "tap")).toEqual({
      status: "refused",
    })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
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
      "eido prepared another change, so nothing was signed.",
    ],
    [
      { status: "stale" },
      "alert",
      "This changed since you opened it. Nothing was saved.",
    ],
    [
      { status: "expired" },
      "alert",
      "Your session ended. Sign in again, then retry.",
    ],
    [
      { status: "unreachable" },
      "alert",
      "No answer from your Mac. Nothing changed.",
    ],
    [
      { status: "refused" },
      "alert",
      "eido did not take the change. Nothing changed.",
    ],
    [{ status: "refused", message: "no" }, "alert", "no"],
  ] as const)("says %j", (outcome, role, text) => {
    expect(outcomeMessage(outcome)).toEqual({ role, text })
  })
})
