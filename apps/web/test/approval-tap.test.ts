import { createHash } from "node:crypto"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { batchStrength, tapBatch } from "@/lib/approval/batch"
import {
  strengthOf,
  strengthOnceEdited,
  tapApproval,
  tapEffect,
} from "@/lib/approval/sign"
import { json, stubOwnerGate } from "./owner-gate"

const payload = '{"args":{"title":"Buy stamps"},"kind":"things.add_todo"}'
const step = (intentId: string): GatePrepareApproval => ({
  intentId,
  kind: "things.add_todo",
  party: "eido",
  origin: "reactive",
  state: "pending",
  payload,
  payloadHash: createHash("sha256").update(payload).digest("hex"),
  nonce: "N".repeat(43),
  documentIds: [],
})
const hashOf = (item: GatePrepareApproval) => ({
  intentId: item.intentId,
  payloadHash: item.payloadHash,
})
const TAP_ALL = "/intents/tap"
const approved = (intentId: string) =>
  json(200, { intentId, state: "approved", nudge: false })

afterEach(() => vi.unstubAllGlobals())

describe("what a tap is said to do", () => {
  test("a draft is never said to be undone, and everything else is", () => {
    expect(tapEffect(["things.add_todo", "email.label"])).toBe(
      "Takes effect at once. You can undo it after."
    )
    expect(tapEffect(["email.draft"])).toBe(
      "Takes effect at once. The draft stays until you delete it in your mail."
    )
    expect(tapEffect(["email.draft", "email.draft"])).toBe(
      "Takes effect at once. Drafts stay until you delete them in your mail."
    )
    expect(tapEffect(["email.draft", "email.label"])).toBe(
      "Takes effect at once. You can undo it after. The draft stays until you delete it in your mail."
    )
  })
})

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

  test("material that tried to give orders is signed, except in the owner's own to-dos", () => {
    const injection: GatePrepareApproval["injection"] = {
      reasons: ["fence-tag"],
    }
    expect(strengthOf({ kind: "email.draft" })).toBe("tap")
    expect(strengthOf({ kind: "email.draft", injection })).toBe("passkey")
    expect(strengthOf({ kind: "things.add_todo", injection })).toBe("tap")
  })

  test("the gate's own word goes first, and an edited step takes the passkey but for to-dos and drafts", () => {
    expect(strengthOf({ kind: "file.rename", confirm: "passkey" })).toBe(
      "passkey"
    )
    expect(strengthOf({ kind: "file.rename", editedFrom: "x" })).toBe("passkey")
    expect(strengthOnceEdited({ kind: "file.rename" })).toBe("passkey")
    expect(strengthOnceEdited({ kind: "email.label" })).toBe("passkey")
    expect(strengthOnceEdited({ kind: "email.draft" })).toBe("tap")
    expect(strengthOnceEdited({ kind: "things.update_todo" })).toBe("tap")
    expect(strengthOnceEdited({ kind: "apple.reminder_create" })).toBe(
      "passkey"
    )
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
  test("invariant: names the one step it approves and the payload that was on screen", async () => {
    const calls = stubOwnerGate({ "/intents/a%2F1/tap": approved("a/1") })
    expect(await tapApproval(step("a/1"))).toEqual({
      ok: true,
      value: { intentId: "a/1", state: "approved", nudge: false },
    })
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/intents/a%2F1/tap",
        body: { payloadHash: step("a/1").payloadHash },
      },
    ])
  })

  test("says apart from other refusals that the gate holds something else now", async () => {
    const refusal = (reason: string) =>
      json(409, {
        code: "batch_refused",
        reason,
        intentId: "a",
        message: "nothing was approved",
      })
    stubOwnerGate({ "/intents/a/tap": refusal("changed") })
    expect(await tapApproval(step("a"))).toEqual({
      ok: false,
      error: {
        code: "changed",
        message: "It changed since you read it, so it still waits.",
      },
    })
    stubOwnerGate({ "/intents/a/tap": refusal("ineligible") })
    expect(await tapApproval(step("a"))).toMatchObject({
      error: { code: "batch_refused" },
    })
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
  test("invariant: go as one request that names the payload each step showed", async () => {
    const items = [{ intentId: "a", execution: "executed" }, { intentId: "b" }]
    const calls = stubOwnerGate({
      [TAP_ALL]: json(200, { state: "approved", nudge: false, items }),
    })
    expect(await tapBatch([step("a"), step("b")])).toMatchObject({
      status: "approved",
      result: { items },
    })
    expect(calls).toEqual([
      {
        method: "POST",
        path: TAP_ALL,
        body: { items: [hashOf(step("a")), hashOf(step("b"))] },
      },
    ])
  })

  test.each([
    [
      "the session ended",
      json(401, { code: "unauthenticated", message: "sign in" }),
      { status: "unauthenticated" },
    ],
    [
      "one is no longer waiting",
      json(409, {
        code: "batch_refused",
        message: "nothing was approved",
        reason: "not_pending",
        intentId: "b",
      }),
      { status: "refused", reason: "not_pending", intentId: "b" },
    ],
    [
      "one does not exist",
      json(404, { code: "not_found", message: "no such intent" }),
      { status: "refused", reason: "not_found" },
    ],
    [
      "the gate failed, which says nothing about what it took",
      json(500, { code: "internal", message: "failed" }),
      { status: "unconfirmed" },
    ],
    [
      "the answer cannot be read",
      json(200, { state: "approved" }),
      { status: "unconfirmed" },
    ],
  ])("%s", async (_, answer, outcome) => {
    stubOwnerGate({ [TAP_ALL]: answer })
    expect(await tapBatch([step("a"), step("b")])).toEqual(outcome)
  })

  test("no answer leaves open whether they ran", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await tapBatch([step("a")])).toEqual({ status: "unconfirmed" })
  })

  test("a changed payload names its step and sends nothing", async () => {
    const calls = stubOwnerGate({})
    expect(
      await tapBatch([step("a"), { ...step("b"), payload: "{}" }])
    ).toEqual({ status: "payload_changed", intentId: "b" })
    expect(calls).toEqual([])
  })
})
