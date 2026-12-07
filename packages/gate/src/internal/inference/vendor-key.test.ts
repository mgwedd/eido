import type { DatabaseSync } from "node:sqlite"
import {
  validateGateApiError,
  validateGateControlPrepared,
  validateGateInferenceKeySaved,
} from "@eido/schemas"
import type { InferenceVendor } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { verifyChain } from "../audit"
import { openControlDb } from "../control-db"
import type { GateRequest, Reply } from "../http"
import { WEBAUTHN, auditRows, controlAuthorization } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import type { Vault } from "../vault/vault"
import { inferenceRoute } from "./routes"
import { vendorKeyEntry } from "./vendor-key"

// Synthetic keys only. The first is stored by a signed ceremony; the second must never be.
const KEY = "sk-test-not-a-real-key-0001"
const OTHER_KEY = "sk-test-not-a-real-key-0002"

type State = {
  db: DatabaseSync
  vault?: Vault
  webAuthn?: typeof WEBAUTHN
}

function request(path: string, body: unknown): GateRequest {
  return {
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () =>
      Promise.resolve({
        ok: true,
        text: typeof body === "string" ? body : JSON.stringify(body),
      }),
  }
}

async function control(
  state: State,
  path: string,
  body: unknown
): Promise<Reply> {
  const reply = await inferenceRoute(request(path, body), state, "control")
  if (reply === undefined) throw new Error(`${path} was not routed`)
  return reply
}

function newState(options: Partial<State> = {}): State & { vault: Vault } {
  return {
    db: openControlDb(":memory:"),
    vault: new InMemoryVault(),
    webAuthn: WEBAUTHN,
    ...options,
  }
}

function errorCode(reply: Reply): string | undefined {
  const checked = validateGateApiError(reply.body)
  return checked.ok ? checked.value.code : undefined
}

/** Prepares over the route and signs the way the owner's device does. */
async function prepareAndSign(
  state: State,
  vendor: InferenceVendor,
  action: "set" | "remove"
) {
  const reply = await control(state, "/inference/keys/prepare", {
    vendor,
    action,
  })
  const prepared = validateGateControlPrepared(reply.body)
  if (!prepared.ok) throw new Error(`prepare refused: ${JSON.stringify(reply)}`)
  const signed = controlAuthorization(state.db, {
    id: prepared.value.id,
    purpose: prepared.value.purpose,
    target: prepared.value.target,
    payload: prepared.value.payload,
    payloadHash: prepared.value.payloadHash,
    nonce: prepared.value.nonce,
  })
  return { prepared: prepared.value, authorization: signed.request }
}

/** The same authorization with the assertion's signature replaced by one that cannot verify. */
function withWrongSignature(authorization: unknown): unknown {
  if (
    typeof authorization !== "object" ||
    authorization === null ||
    !("assertion" in authorization)
  )
    throw new Error("the fixture authorization has no assertion")
  const { assertion } = authorization
  if (
    typeof assertion !== "object" ||
    assertion === null ||
    !("signature" in assertion) ||
    typeof assertion.signature !== "string"
  )
    throw new Error("the fixture assertion has no signature")
  return {
    ...authorization,
    assertion: {
      ...assertion,
      signature: "A".repeat(assertion.signature.length),
    },
  }
}

const stored = (vault: Vault, vendor: InferenceVendor) =>
  vault.get(vendorKeyEntry(vendor))

describe("preparing a key ceremony", () => {
  it("names the action and the vendor for the device to show, never a key", async () => {
    const state = newState()
    const { prepared } = await prepareAndSign(state, "openai", "set")
    expect(prepared.target).toBe("inference_key:openai")
    expect(JSON.parse(prepared.payload)).toEqual({
      action: "inference.key.set",
      vendor: "openai",
    })
  })

  it("puts the paid-tier notice into what the owner signs for a Gemini key", async () => {
    const state = newState()
    const { prepared } = await prepareAndSign(state, "gemini", "set")
    expect(JSON.parse(prepared.payload)).toEqual({
      action: "inference.key.set",
      vendor: "gemini",
      notice: "use a billing-enabled (paid tier) key",
    })
  })

  it("has no notice when a Gemini key is removed", async () => {
    const state = newState()
    const { prepared } = await prepareAndSign(state, "gemini", "remove")
    expect(JSON.parse(prepared.payload)).toEqual({
      action: "inference.key.remove",
      vendor: "gemini",
    })
  })

  it.each([
    ["an unknown vendor", { vendor: "mistral", action: "set" }],
    ["an unknown action", { vendor: "openai", action: "rotate" }],
    ["no vendor", { action: "set" }],
  ])("refuses %s", async (_name, body) => {
    const reply = await control(newState(), "/inference/keys/prepare", body)
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
  })

  it("refuses a body that is not JSON", async () => {
    const reply = await control(newState(), "/inference/keys/prepare", "{nope")
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
  })
})

describe("setting a key", () => {
  it("stores the key in the vault under the signed ceremony and audits it, without the key", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "anthropic", "set")
    const reply = await control(state, "/inference/keys/set", {
      vendor: "anthropic",
      key: KEY,
      authorization,
    })
    expect(reply.status).toBe(200)
    expect(validateGateInferenceKeySaved(reply.body)).toEqual({
      ok: true,
      value: { vendor: "anthropic", action: "set" },
    })
    expect(await stored(state.vault, "anthropic")).toBe(KEY)
    expect(await stored(state.vault, "openai")).toBeUndefined()
    const rows = auditRows(state.db).filter(
      (row) => row.action === "inference.key.set"
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: "owner", target: "anthropic" })
    expect(verifyChain(state.db).ok).toBe(true)
    expect(
      JSON.stringify([
        reply,
        state.db.prepare("SELECT * FROM audit_log").all(),
        state.db.prepare("SELECT * FROM control_approvals").all(),
      ])
    ).not.toContain(KEY)
  })

  it("refuses a request with no authorization and stores nothing", async () => {
    const state = newState()
    const reply = await control(state, "/inference/keys/set", {
      vendor: "anthropic",
      key: KEY,
    })
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
    expect(await stored(state.vault, "anthropic")).toBeUndefined()
  })

  it("refuses an authorization with an assertion that does not verify", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "anthropic", "set")
    const reply = await control(state, "/inference/keys/set", {
      vendor: "anthropic",
      key: KEY,
      authorization: withWrongSignature(authorization),
    })
    expect([reply.status, errorCode(reply)]).toEqual([
      403,
      "verification_failed",
    ])
    expect(await stored(state.vault, "anthropic")).toBeUndefined()
    expect(
      auditRows(state.db).filter((row) => row.action === "inference.key.set")
    ).toEqual([])
  })

  it("refuses a ceremony signed for another vendor", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "anthropic", "set")
    const reply = await control(state, "/inference/keys/set", {
      vendor: "openai",
      key: KEY,
      authorization,
    })
    expect(errorCode(reply)).toBe("verification_failed")
    expect(await stored(state.vault, "openai")).toBeUndefined()
    expect(await stored(state.vault, "anthropic")).toBeUndefined()
  })

  it("refuses a remove ceremony used to set a key", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "openai", "remove")
    const reply = await control(state, "/inference/keys/set", {
      vendor: "openai",
      key: KEY,
      authorization,
    })
    expect(errorCode(reply)).toBe("verification_failed")
    expect(await stored(state.vault, "openai")).toBeUndefined()
  })

  it("refuses to use one signature twice and keeps the first key", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "gemini", "set")
    const body = { vendor: "gemini", authorization }
    expect(
      (await control(state, "/inference/keys/set", { ...body, key: KEY }))
        .status
    ).toBe(200)
    const replay = await control(state, "/inference/keys/set", {
      ...body,
      key: OTHER_KEY,
    })
    expect(errorCode(replay)).toBe("verification_failed")
    expect(await stored(state.vault, "gemini")).toBe(KEY)
  })

  it("refuses a key that is not printable ASCII, which cannot go in a header", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "openai", "set")
    const reply = await control(state, "/inference/keys/set", {
      vendor: "openai",
      key: "sk-has a space-0001",
      authorization,
    })
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
    expect(await stored(state.vault, "openai")).toBeUndefined()
  })

  it("answers 503 when the gate has no vault", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "openai", "set")
    const reply = await control(
      { db: state.db, webAuthn: WEBAUTHN },
      "/inference/keys/set",
      { vendor: "openai", key: KEY, authorization }
    )
    expect([reply.status, errorCode(reply)]).toEqual([503, "unavailable"])
  })

  it("answers 503 when WebAuthn is unavailable", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, "openai", "set")
    const reply = await control(
      { db: state.db, vault: state.vault },
      "/inference/keys/set",
      { vendor: "openai", key: KEY, authorization }
    )
    expect([reply.status, errorCode(reply)]).toEqual([503, "unavailable"])
    expect(await stored(state.vault, "openai")).toBeUndefined()
  })
})

describe("removing a key", () => {
  async function withStoredKey(): Promise<State & { vault: Vault }> {
    const state = newState()
    await state.vault.set(vendorKeyEntry("openai"), KEY)
    return state
  }

  it("deletes the key under the signed ceremony and audits it", async () => {
    const state = await withStoredKey()
    const { authorization } = await prepareAndSign(state, "openai", "remove")
    const reply = await control(state, "/inference/keys/remove", {
      vendor: "openai",
      authorization,
    })
    expect(validateGateInferenceKeySaved(reply.body)).toEqual({
      ok: true,
      value: { vendor: "openai", action: "remove" },
    })
    expect(await stored(state.vault, "openai")).toBeUndefined()
    expect(
      auditRows(state.db).filter((row) => row.action === "inference.key.remove")
    ).toHaveLength(1)
  })

  it("refuses a request with no authorization and keeps the key", async () => {
    const state = await withStoredKey()
    const reply = await control(state, "/inference/keys/remove", {
      vendor: "openai",
    })
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
    expect(await stored(state.vault, "openai")).toBe(KEY)
  })

  it("refuses a set ceremony used to remove a key", async () => {
    const state = await withStoredKey()
    const { authorization } = await prepareAndSign(state, "openai", "set")
    const reply = await control(state, "/inference/keys/remove", {
      vendor: "openai",
      authorization,
    })
    expect(errorCode(reply)).toBe("verification_failed")
    expect(await stored(state.vault, "openai")).toBe(KEY)
  })

  it("refuses a ceremony signed for another vendor and keeps the key", async () => {
    const state = await withStoredKey()
    const { authorization } = await prepareAndSign(state, "gemini", "remove")
    const reply = await control(state, "/inference/keys/remove", {
      vendor: "openai",
      authorization,
    })
    expect(errorCode(reply)).toBe("verification_failed")
    expect(await stored(state.vault, "openai")).toBe(KEY)
  })

  it("answers 503 without a vault and without WebAuthn", async () => {
    const state = await withStoredKey()
    const { authorization } = await prepareAndSign(state, "openai", "remove")
    const body = { vendor: "openai", authorization }
    const noVault = await control(
      { db: state.db, webAuthn: WEBAUTHN },
      "/inference/keys/remove",
      body
    )
    const noWebAuthn = await control(
      { db: state.db, vault: state.vault },
      "/inference/keys/remove",
      body
    )
    expect([noVault.status, noWebAuthn.status]).toEqual([503, 503])
    expect(await stored(state.vault, "openai")).toBe(KEY)
  })
})

describe("routing", () => {
  it("serves the key routes on the control listener only", async () => {
    const state = newState()
    for (const path of [
      "/inference/keys/prepare",
      "/inference/keys/set",
      "/inference/keys/remove",
    ]) {
      expect(
        await inferenceRoute(request(path, {}), state, "data")
      ).toBeUndefined()
    }
  })

  it("does not route a GET to a key path", async () => {
    const reply = await inferenceRoute(
      { ...request("/inference/keys/set", {}), method: "GET" },
      newState(),
      "control"
    )
    expect(reply).toBeUndefined()
  })
})
