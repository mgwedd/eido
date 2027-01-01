import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  answerPasswordNotice,
  countDrops,
  declineSuggestion,
  loadAccess,
  loadSwitchedOn,
  loadPasswordNotice,
  saveAccess,
  tryAccess,
} from "../lib/access/api"
import { FakeCredential, FAKE_ASSERTION, stubPasskey } from "./admin-webauthn"
import {
  ACCESS_HASH,
  accessRules,
  accessView,
  passwordNotice,
  tryAnswer,
} from "./fixtures/access"
import { json, preparedSettings, stubOwnerGate } from "./owner-gate"

const value = { rules: accessRules({ dial: 5 }), replaces: ACCESS_HASH }
const saved = accessView({ rules: value.rules, hash: "c".repeat(64) })

function prepared(over: Record<string, unknown> = {}) {
  const { settings, ...ceremony } = preparedSettings("access-rules", value)
  return { ...ceremony, value: settings, ...over }
}

beforeEach(() => {
  vi.stubGlobal("window", {
    location: { hostname: "eido.example.invalid" },
  })
})
afterEach(() => vi.unstubAllGlobals())

describe("opening", () => {
  test("signs exactly the rules it prepared and sends them with the assertion", async () => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const calls = stubOwnerGate({
      "/access/prepare": json(200, prepared()),
      "/access/complete": json(200, saved),
    })
    expect(await saveAccess(value, "passkey")).toEqual({
      status: "saved",
      view: saved,
    })
    expect(get).toHaveBeenCalledOnce()
    expect(calls).toEqual([
      { method: "POST", path: "/access/prepare", body: value },
      {
        method: "POST",
        path: "/access/complete",
        body: {
          value,
          authorization: {
            id: "ctl-9",
            nonce: "N".repeat(43),
            assertion: FAKE_ASSERTION,
          },
        },
      },
    ])
  })

  test.each([
    ["other rules", { value: { ...value, rules: accessRules({ dial: 4 }) } }],
    ["another hash", { payloadHash: "0".repeat(64) }],
    ["another challenge", { challenge: "A".repeat(43) }],
  ])("signs nothing when the gate prepared %s", async (_, over) => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const calls = stubOwnerGate({
      "/access/prepare": json(200, prepared(over)),
    })
    expect(await saveAccess(value, "passkey")).toEqual({
      status: "failed",
      message: "eido prepared another change, so nothing was signed.",
    })
    expect(get).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  test("a cancelled prompt sends nothing", async () => {
    stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
    const calls = stubOwnerGate({ "/access/prepare": json(200, prepared()) })
    expect(await saveAccess(value, "passkey")).toEqual({ status: "cancelled" })
    expect(calls).toHaveLength(1)
  })
})

describe("closing", () => {
  test("invariant: closing never asks for the passkey", async () => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const calls = stubOwnerGate({ "/access/close": json(200, saved) })
    expect(await saveAccess(value, "tap")).toEqual({
      status: "saved",
      view: saved,
    })
    expect(calls).toEqual([
      { method: "POST", path: "/access/close", body: value },
    ])
    expect(get).not.toHaveBeenCalled()
  })

  test("the gate says that it opens something after all", async () => {
    stubOwnerGate({
      "/access/close": json(409, { code: "opens_access", message: "opens" }),
    })
    expect(await saveAccess(value, "tap")).toEqual({ status: "opens" })
  })

  test("refused with other rules in force, those come back to look at", async () => {
    stubOwnerGate({
      "/access/close": json(409, { code: "stale", message: "changed" }),
      "/access": json(200, saved),
    })
    expect(await saveAccess(value, "tap")).toEqual({
      status: "stale",
      view: saved,
    })
  })

  test.each([
    ["the session ended", json(401, {}), { status: "expired" }],
    [
      "the gate could not verify what it holds",
      json(503, {}),
      { status: "failed", message: "Not saved. Nothing changed." },
    ],
  ])("%s", async (_, answer, outcome) => {
    stubOwnerGate({
      "/access/close": answer,
      "/access": json(200, accessView()),
    })
    expect(await saveAccess(value, "tap")).toEqual(outcome)
  })

  test("nothing was sent when the Mac did not answer to preparing it", async () => {
    const calls = stubOwnerGate({})
    expect(await saveAccess(value, "passkey")).toEqual({
      status: "failed",
      message: "No answer from your Mac. Nothing changed. Try again.",
    })
    expect(calls.map(({ path }) => path)).toEqual(["/access/prepare"])
  })

  test("a refusal, and then no rules to compare with, changes nothing", async () => {
    stubOwnerGate({ "/access/close": json(409, { error: {} }) })
    expect(await saveAccess(value, "tap")).toEqual({
      status: "failed",
      message: "Not saved. Nothing changed.",
    })
  })
})

describe("an answer that never came", () => {
  const ways = [
    ["the call broke off", undefined],
    ["the answer is not the rules", json(200, { rules: 1 })],
    ["the gate broke down", json(500, {})],
  ] as const
  const gate = (
    path: string,
    answer: ReturnType<typeof json> | undefined,
    now: ReturnType<typeof json> | undefined
  ) =>
    stubOwnerGate({
      "/access/prepare": json(200, prepared()),
      ...(answer === undefined ? {} : { [path]: answer }),
      ...(now === undefined ? {} : { "/access": now }),
    })

  test.each(ways)(
    "%s: the rules in force say what happened",
    async (_, way) => {
      stubPasskey(() => Promise.resolve(new FakeCredential()))
      for (const [path, strength] of [
        ["/access/complete", "passkey"],
        ["/access/close", "tap"],
      ] as const) {
        // It took: the rules sent are in force.
        const took = accessView({ rules: value.rules, hash: "e".repeat(64) })
        gate(path, way, json(200, took))
        expect(await saveAccess(value, strength)).toEqual({
          status: "saved",
          view: took,
        })
        // It did not.
        gate(path, way, json(200, accessView()))
        expect(await saveAccess(value, strength)).toMatchObject({
          status: "failed",
          message: expect.stringContaining("Nothing changed.") as string,
        })
        // Someone else changed them.
        const other = accessView({
          rules: accessRules({ dial: 1 }),
          hash: "f".repeat(64),
        })
        gate(path, way, json(200, other))
        expect(await saveAccess(value, strength)).toEqual({
          status: "stale",
          view: other,
        })
      }
    }
  )

  test("with no rules to read either, it says nothing is known, until a check", async () => {
    gate("/access/close", undefined, undefined)
    const outcome = await saveAccess(value, "tap")
    if (outcome.status !== "unknown") throw new Error(outcome.status)
    expect(await outcome.check()).toMatchObject({ status: "unknown" })
    const took = accessView({ rules: value.rules, hash: "e".repeat(64) })
    gate("/access/close", undefined, json(200, took))
    expect(await outcome.check()).toEqual({ status: "saved", view: took })
  })

  test("a passkey the gate does not take is told apart from a change that opens", async () => {
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    gate(
      "/access/complete",
      json(409, { code: "already_decided", message: "refused" }),
      json(200, accessView())
    )
    expect(await saveAccess(value, "passkey")).toEqual({ status: "refused" })
  })

  test("a signature that came too late says to ask again, while the same rules stand", async () => {
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    gate(
      "/access/complete",
      json(409, { code: "stale", message: "it is too old; ask for it again" }),
      json(200, accessView())
    )
    expect(await saveAccess(value, "passkey")).toEqual({
      status: "failed",
      message: "Not saved: it is too old; ask for it again.",
    })
  })
})

test("an older eido has no such page, which is not an error", async () => {
  stubOwnerGate({ "/access": json(404, { code: "not_found", message: "no" }) })
  expect(await loadAccess()).toEqual({ status: "older" })
  stubOwnerGate({ "/access": json(500, {}) })
  expect(await loadAccess()).toEqual({ status: "error" })
})

test("declining names the suggestion, and a refusal is told", async () => {
  const id = "b".repeat(64)
  const calls = stubOwnerGate({
    "/access/suggestions/decline": json(200, saved),
  })
  expect(await declineSuggestion(id)).toEqual(saved)
  expect(calls[0]?.body).toEqual({ id })
  stubOwnerGate({ "/access/suggestions/decline": json(404, {}) })
  expect(await declineSuggestion(id)).toBeUndefined()
})

test("what a closing would drop is counted over every party and area, or not said", async () => {
  const value = { rules: accessRules(), replaces: ACCESS_HASH }
  const calls = stubOwnerGate({
    "/access/close/drops": json(200, {
      drops: [
        { party: "claude", area: "email", count: 2 },
        { party: "claude", area: "todos", count: 1 },
      ],
    }),
  })
  expect(await countDrops(value)).toBe(3)
  expect(calls).toEqual([
    { method: "POST", path: "/access/close/drops", body: value },
  ])
  stubOwnerGate({
    "/access/close/drops": json(409, { code: "opens_access", message: "no" }),
  })
  expect(await countDrops(value)).toBeUndefined()
})

test("what a signature switches on again is asked about exactly those rules", async () => {
  const value = { rules: accessRules(), replaces: ACCESS_HASH }
  const path = "/access/prepare/tools"
  const calls = stubOwnerGate({ [path]: json(200, { tools: ["ask_local"] }) })
  expect(await loadSwitchedOn(value)).toEqual({
    status: "ready",
    tools: ["ask_local"],
  })
  expect(calls).toEqual([{ method: "POST", path, body: value }])
  stubOwnerGate({ [path]: json(401, {}) })
  expect(await loadSwitchedOn(value)).toEqual({ status: "expired" })
  for (const answer of [
    json(409, { code: "stale", message: "changed" }),
    json(200, { tools: "all" }),
  ]) {
    stubOwnerGate({ [path]: answer })
    expect(await loadSwitchedOn(value)).toEqual({ status: "error" })
  }
})

describe("the test bench", () => {
  const request = {
    area: "email",
    text: "Hello",
    rules: accessRules(),
    party: "claude",
  } as const
  const ask = () => tryAccess(request, new AbortController().signal)

  test("sends the text and the rules on screen to core", async () => {
    const calls = stubOwnerGate({
      "/api/core/access/try": json(200, tryAnswer()),
    })
    expect(await ask()).toEqual({ status: "ready", answer: tryAnswer() })
    expect(calls[0]?.body).toEqual(request)
  })

  test.each([
    ["the model is not ready", json(503, {}), "busy"],
    ["the session ended", json(401, {}), "expired"],
    ["core refused", json(400, {}), "error"],
    ["the answer has no shape", json(200, { see: 1 }), "error"],
  ])("%s", async (_, answer, status) => {
    stubOwnerGate({ "/api/core/access/try": answer })
    expect(await ask()).toEqual({ status })
  })

  test("core does not answer", async () => {
    stubOwnerGate({})
    expect(await ask()).toEqual({ status: "error" })
  })
})

describe("the password notice", () => {
  const path = "/api/core/password-notice"
  test("is read, and answered with one word", async () => {
    const calls = stubOwnerGate({
      [path]: ({ method }) =>
        json(200, passwordNotice({ off: method === "POST" })),
    })
    expect(await loadPasswordNotice(new AbortController().signal)).toEqual(
      passwordNotice()
    )
    expect(await answerPasswordNotice("off")).toEqual(
      passwordNotice({ off: true })
    )
    expect(calls.map(({ method, body }) => [method, body])).toEqual([
      ["GET", undefined],
      ["POST", { answer: "off" }],
    ])
  })

  test.each([
    ["core has no documents", json(404, {})],
    ["the answer has no shape", json(200, { count: "1" })],
  ])("%s: there is no notice", async (_, answer) => {
    stubOwnerGate({ [path]: answer })
    expect(
      await loadPasswordNotice(new AbortController().signal)
    ).toBeUndefined()
    stubOwnerGate({})
    expect(await answerPasswordNotice("seen")).toBeUndefined()
  })
})
