import { createHash } from "node:crypto"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { batchStrength, tapBatch } from "@/lib/approval/batch"
import { strengthOf, tapApproval } from "@/lib/approval/sign"
import { json, stubOwnerGate } from "./owner-gate"

const payload = '{"args":{"title":"Buy stamps"},"kind":"things.add_todo"}'
const step = (intentId: string): GatePrepareApproval => ({
  intentId,
  kind: "things.add_todo",
  origin: "reactive",
  state: "pending",
  payload,
  payloadHash: createHash("sha256").update(payload).digest("hex"),
  nonce: "N".repeat(43),
  documentIds: [],
})
const approved = (intentId: string) =>
  json(200, { intentId, state: "approved", nudge: false })

afterEach(() => vi.unstubAllGlobals())

describe("how a step is confirmed", () => {
  test("invariant: what others see, or cannot be taken back, is never a tap", () => {
    for (const kind of [
      "email.send",
      "email.trash",
      "messages.send",
      "calendar.create",
      "file.delete",
    ] as const)
      expect(strengthOf({ kind }), kind).toBe("passkey")
    expect(strengthOf({ kind: "things.add_todo" })).toBe("tap")
  })

  test("material that tried to give orders is signed, whatever the step", () => {
    expect(
      strengthOf({
        kind: "things.add_todo",
        injection: { reasons: ["fence-tag"] },
      })
    ).toBe("passkey")
  })

  test("one that was altered and put up again is signed, whatever the step", () => {
    const again = { ...step("again"), confirm: "passkey" } as const
    expect(strengthOf(again)).toBe("passkey")
    expect(batchStrength([step("a"), again])).toBe("passkey")
  })

  test("one signed step in a batch signs the batch", () => {
    const mail = { ...step("c"), kind: "email.send" } as const
    expect(batchStrength([step("a"), step("b")])).toBe("tap")
    expect(batchStrength([step("a"), mail])).toBe("passkey")
  })
})

describe("a tap", () => {
  test("names the one step it approves, and sends nothing else", async () => {
    const calls = stubOwnerGate({ "/intents/a%2F1/tap": approved("a/1") })
    expect(await tapApproval(step("a/1"))).toEqual({
      ok: true,
      value: { intentId: "a/1", state: "approved", nudge: false },
    })
    expect(calls).toEqual([
      { method: "POST", path: "/intents/a%2F1/tap", body: {} },
    ])
  })

  test("sends nothing when the payload is not what its hash says", async () => {
    const calls = stubOwnerGate({ "/intents/a/tap": approved("a") })
    expect(
      await tapApproval({ ...step("a"), payload: payload.replace("B", "b") })
    ).toMatchObject({ ok: false, error: { code: "payload_changed" } })
    expect(calls).toEqual([])
  })
})

describe("several taps", () => {
  test("go one after another, in the order shown", async () => {
    const calls = stubOwnerGate({
      "/intents/a/tap": approved("a"),
      "/intents/b/tap": approved("b"),
    })
    expect(await tapBatch([step("a"), step("b")])).toEqual({
      status: "approved",
      result: { items: [{ intentId: "a" }, { intentId: "b" }] },
    })
    expect(calls.map((call) => call.path)).toEqual([
      "/intents/a/tap",
      "/intents/b/tap",
    ])
  })

  test("stop at the first refusal, and say which one", async () => {
    const calls = stubOwnerGate({
      "/intents/a/tap": approved("a"),
      "/intents/b/tap": json(403, {
        code: "verification_failed",
        message: "this one is approved with your passkey",
      }),
      "/intents/c/tap": approved("c"),
    })
    expect(await tapBatch([step("a"), step("b"), step("c")])).toMatchObject({
      status: "approved",
      result: { items: [{ intentId: "a" }] },
      stopped: { intentId: "b" },
    })
    expect(calls).toHaveLength(2)
  })

  test.each([
    [
      "the session ended",
      json(401, { code: "unauthenticated", message: "sign in" }),
      { status: "unauthenticated" },
    ],
    [
      "the gate refused the first",
      json(409, { code: "already_decided", message: "decided" }),
      { status: "refused", intentId: "a" },
    ],
  ])("%s", async (_, answer, outcome) => {
    stubOwnerGate({ "/intents/a/tap": answer })
    expect(await tapBatch([step("a"), step("b")])).toEqual(outcome)
  })

  test("no answer leaves open whether the first ran", async () => {
    stubOwnerGate({})
    expect(await tapBatch([step("a")])).toEqual({ status: "unconfirmed" })
  })

  test("a changed payload names its step and sends nothing", async () => {
    const calls = stubOwnerGate({})
    expect(await tapBatch([{ ...step("a"), payload: "{}" }])).toEqual({
      status: "payload_changed",
      intentId: "a",
    })
    expect(calls).toEqual([])
  })
})
