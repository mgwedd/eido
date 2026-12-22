// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch and navigator.credentials.get return promises, so their stubs are async functions with nothing to await */
import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { prepareBatch, signBatch } from "@/lib/approval/batch"
import { toBase64url } from "@/lib/approval/challenge"
import "./enrolled-credentials-stub"
import { stubBatchGate, hashOf } from "./batch-gate-stub"
import { batchPrepared } from "./fixtures/queue-batch"

const items = () => [
  batchPrepared("todo-1", hashOf("todo-1")),
  batchPrepared("reminder-2", hashOf("reminder-2")),
]

class FakeAssertionResponse {
  authenticatorData = new Uint8Array([1, 2]).buffer
  clientDataJSON = new Uint8Array([3]).buffer
  signature = new Uint8Array([4, 5]).buffer
}
class FakeCredential {
  rawId = new Uint8Array([9]).buffer
  response = new FakeAssertionResponse()
}

function stubPasskey(
  get: (options: CredentialRequestOptions) => Promise<unknown> = async () =>
    new FakeCredential()
) {
  vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertionResponse)
  vi.stubGlobal("PublicKeyCredential", FakeCredential)
  const spy = vi.fn(get)
  vi.stubGlobal("navigator", {
    userAgent: "",
    maxTouchPoints: 0,
    credentials: { get: spy },
  })
  return spy
}

function stubGate(answer: () => Promise<Response>) {
  const spy = vi.fn<typeof fetch>(() => answer())
  vi.stubGlobal("fetch", spy)
  return spy
}

const approved = {
  state: "approved",
  nudge: false,
  items: [{ intentId: "todo-1" }, { intentId: "reminder-2" }],
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("signBatch", () => {
  it("signs one challenge over every item and posts them with the assertion", async () => {
    const passkey = stubPasskey()
    const gate = stubGate(async () => Response.json(approved))
    expect(await signBatch(items())).toEqual({
      status: "approved",
      result: approved,
    })

    const expected = createHash("sha256")
      .update(
        `["eido.approval-batch.v1",[["${hashOf("todo-1")}","todo-1","${"a".repeat(43)}"],["${hashOf("reminder-2")}","reminder-2","${"b".repeat(43)}"]]]`
      )
      .digest("base64url")
    const publicKey = passkey.mock.calls[0]?.[0].publicKey
    expect(toBase64url(publicKey?.challenge as ArrayBuffer)).toBe(expected)
    expect(publicKey?.userVerification).toBe("required")

    const [url, init] = gate.mock.calls[0] ?? []
    expect(url).toBe("/api/gate/approvals/batch/decision")
    expect(JSON.parse(init?.body as string)).toEqual({
      items: [
        { intentId: "todo-1", nonce: "a".repeat(43) },
        { intentId: "reminder-2", nonce: "b".repeat(43) },
      ],
      assertion: {
        credentialId: "CQ",
        authenticatorData: "AQI",
        clientDataJSON: "Aw",
        signature: "BAU",
      },
    })
  })

  it("does not touch the passkey or the gate when one payload differs from its hash", async () => {
    const passkey = stubPasskey()
    const gate = stubGate(async () => Response.json(approved))
    const [first, second] = items()
    if (!first || !second) throw new Error("two fixtures")
    const tampered = {
      ...second,
      payload: second.payload.replace("Buy", "Sell"),
    }
    expect(await signBatch([first, tampered])).toEqual({
      status: "payload_changed",
      intentId: "reminder-2",
    })
    expect(passkey).not.toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
  })

  it("sends nothing when the passkey prompt is dismissed", async () => {
    stubPasskey(async () => {
      throw new DOMException("dismissed", "NotAllowedError")
    })
    const gate = stubGate(async () => Response.json(approved))
    expect(await signBatch(items())).toEqual({ status: "cancelled" })
    expect(gate).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: "a refusal naming an item",
      answer: async () =>
        Response.json(
          {
            code: "batch_refused",
            reason: "ineligible",
            intentId: "todo-1",
            message: "an item can only be approved on its own",
          },
          { status: 409 }
        ),
      outcome: {
        status: "refused",
        reason: "ineligible",
        intentId: "todo-1",
      },
    },
    {
      name: "an ended session",
      answer: async () => new Response(null, { status: 401 }),
      outcome: { status: "unauthenticated" },
    },
    {
      name: "a proxy timeout",
      answer: async () => new Response("<html>", { status: 504 }),
      outcome: { status: "unconfirmed" },
    },
    {
      name: "a dropped connection",
      answer: async (): Promise<Response> => {
        throw new TypeError("network")
      },
      outcome: { status: "unconfirmed" },
    },
    {
      name: "a truncated reply",
      answer: async () => new Response('{"state":"appr', { status: 200 }),
      outcome: { status: "unconfirmed" },
    },
  ])("reads $name", async ({ answer, outcome }) => {
    stubPasskey()
    const gate = stubGate(answer)
    expect(await signBatch(items())).toEqual(outcome)
    // Never resent: the gate may already have committed it.
    expect(gate).toHaveBeenCalledOnce()
  })
})

describe("prepareBatch", () => {
  it("stops at the first item that cannot be prepared and names it", async () => {
    const gate = stubBatchGate({ nonce: "hash-mismatch" })
    expect(await prepareBatch(["todo-1", "reminder-2"])).toMatchObject({
      ok: false,
      intentId: "todo-1",
      error: { code: "payload_changed" },
    })
    expect(gate).toHaveBeenCalledOnce()
  })

  it("refuses an answer for a different proposal", async () => {
    stubGate(async () =>
      Response.json(batchPrepared("todo-1", hashOf("todo-1")))
    )
    expect(await prepareBatch(["reminder-2"])).toMatchObject({
      ok: false,
      intentId: "reminder-2",
      error: { code: "invalid_response" },
    })
  })
})
