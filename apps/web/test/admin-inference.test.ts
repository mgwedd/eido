// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Signer, Tapper } from "@/lib/admin/connectors"
import {
  loadCapabilities,
  loadModelNames,
  removeKey,
  setKey,
  setModel,
} from "@/lib/admin/inference"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { controlPrepared, fakeGate, json } from "./fixtures/admin-connectors"
import { capabilities, modelNames } from "./fixtures/inference"

afterEach(() => {
  vi.unstubAllGlobals()
})

function confirming() {
  const shown: (Parameters<Tapper>[0] & { payloadHash?: string })[] = []
  const signed: Signer = (change, send) => {
    shown.push(change)
    return send()
  }
  const tapped: Tapper = (change, send) => {
    shown.push(change)
    return send()
  }
  return { signed, confirm: { signed, tapped }, shown }
}

describe("what the gate holds", () => {
  it("is read, and refused when it says anything more, such as a key", async () => {
    const gate = fakeGate({
      "GET /inference/capabilities": () => json(200, capabilities),
    })
    vi.stubGlobal("fetch", gate.fetch)
    expect(await loadCapabilities()).toMatchObject({ value: capabilities })
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "GET /inference/capabilities": () =>
          json(200, { ...capabilities, secret: "sk-example-0000" }),
      }).fetch
    )
    expect(await loadCapabilities()).toStrictEqual({ kind: "invalid" })
  })
})

describe("the model of a provider", () => {
  const signal = () => new AbortController().signal

  it("is picked from what the provider lists for the key", async () => {
    const gate = fakeGate({
      "POST /inference/models": () =>
        json(200, { vendor: "anthropic", models: modelNames }),
    })
    vi.stubGlobal("fetch", gate.fetch)
    expect(await loadModelNames("anthropic", signal())).toStrictEqual({
      kind: "ok",
      models: modelNames,
    })
    expect(gate.calls[0]?.body).toStrictEqual({ vendor: "anthropic" })
  })

  it.each([
    [
      "the provider refused the key",
      () =>
        json(502, {
          code: "remote_failed",
          reason: "key_refused",
          message: "the provider refused the key",
        }),
      { problem: "Anthropic refused this key. Add it again." },
    ],
    [
      "the gate gave another reason",
      () =>
        json(502, {
          code: "unavailable",
          message: "the provider did not list its models",
        }),
      {
        problem:
          "Could not read the list of models: the provider did not list its models.",
      },
    ],
    [
      "the list is empty",
      () => json(200, { vendor: "anthropic", models: [] }),
      { problem: "Anthropic lists no model that eido can ask." },
    ],
    ["the session ended", () => json(401, {}), { kind: "expired" }],
  ])("says why there is none to pick when %s", async (_, answer, said) => {
    vi.stubGlobal("fetch", fakeGate({ "POST /inference/models": answer }).fetch)
    expect(await loadModelNames("anthropic", signal())).toMatchObject(said)
  })

  it("is saved with the session alone: one request and no passkey", async () => {
    const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
    const gate = fakeGate({
      "POST /inference/model": (call) => json(200, call.body),
    })
    vi.stubGlobal("fetch", gate.fetch)
    expect(await setModel("openai", "example-1")).toStrictEqual({
      kind: "saved",
    })
    expect(gate.calls).toMatchObject([
      {
        method: "POST",
        path: "/inference/model",
        body: { vendor: "openai", model: "example-1" },
      },
    ])
    expect(get).not.toHaveBeenCalled()
  })

  it("passes on why it was not saved", async () => {
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "POST /inference/model": () =>
          json(503, { code: "unavailable", message: "There is no key." }),
      }).fetch
    )
    expect(await setModel("openai", "example-1")).toStrictEqual({
      kind: "refused",
      reason: "There is no key.",
    })
    vi.stubGlobal(
      "fetch",
      fakeGate({
        "POST /inference/model": () =>
          json(502, {
            code: "remote_failed",
            reason: "key_refused",
            message: "401 from the provider",
          }),
      }).fetch
    )
    expect(await setModel("openai", "example-1")).toStrictEqual({
      kind: "refused",
      reason: "OpenAI refused this key. Add it again.",
    })
    vi.stubGlobal(
      "fetch",
      fakeGate({ "POST /inference/model": () => json(401, {}) }).fetch
    )
    expect(await setModel("openai", "example-1")).toStrictEqual({
      kind: "expired",
    })
  })
})

describe("vendor keys", () => {
  const KEY = "sk-example-0000-aaaa"

  function stub(
    vendor: "anthropic" | "gemini",
    extra: Record<string, () => Response> = {}
  ) {
    const gate = fakeGate({
      "POST /inference/keys/prepare": () =>
        json(
          200,
          controlPrepared(`inference_key:${vendor}`, {
            action: "inference.key.set",
            vendor,
            ...(vendor === "gemini"
              ? { notice: "use a billing-enabled (paid tier) key" }
              : {}),
          })
        ),
      "POST /inference/keys/set": () => json(200, { vendor, action: "set" }),
      "POST /inference/keys/remove": () =>
        json(200, { vendor, action: "remove" }),
      ...extra,
    })
    vi.stubGlobal("fetch", gate.fetch)
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    return gate
  }

  it("sends the key only with the signed approval, read at send time", async () => {
    const gate = stub("anthropic")
    const { signed, shown } = confirming()
    let typed = KEY
    const result = await setKey(signed, "anthropic", () => typed)
    expect(result).toStrictEqual({ kind: "saved" })
    expect(shown[0]?.fields).toStrictEqual([
      ["Vendor", "Anthropic"],
      ["Host", "api.anthropic.com"],
    ])
    expect(gate.calls[0]?.body).toStrictEqual({
      vendor: "anthropic",
      action: "set",
    })
    expect(gate.calls[1]).toMatchObject({
      path: "/inference/keys/set",
      body: { vendor: "anthropic", key: KEY },
    })
    typed = ""
  })

  it("warns about a paid-tier key for Gemini, in what is signed", async () => {
    stub("gemini")
    const { signed, shown } = confirming()
    await setKey(signed, "gemini", () => KEY)
    expect(shown[0]?.fields).toContainEqual([
      "Notice",
      "Use a billing-enabled (paid tier) key",
    ])
  })

  it("removes a key on a tap, with no ceremony", async () => {
    const gate = stub("anthropic")
    const { confirm, shown } = confirming()
    expect(await removeKey(confirm.tapped, "anthropic")).toStrictEqual({
      kind: "saved",
    })
    expect(shown).toStrictEqual([
      {
        action: "Remove the Anthropic key",
        fields: [
          ["Vendor", "Anthropic"],
          ["Effect", "Deletes it from your Mac"],
        ],
      },
    ])
    expect(gate.calls).toMatchObject([
      { path: "/inference/keys/remove", body: { vendor: "anthropic" } },
    ])
  })

  it("refuses a key that is too short or has a space, before asking the gate", async () => {
    const gate = stub("anthropic")
    const { signed } = confirming()
    for (const typed of ["short", "has a space in it", ""])
      expect(await setKey(signed, "anthropic", () => typed)).toStrictEqual({
        kind: "refused",
        reason: "a key is 8–512 printable characters with no spaces",
      })
    expect(gate.calls).toStrictEqual([])
  })

  it("signs nothing when the gate prepared another change", async () => {
    stub("anthropic", {
      "POST /inference/keys/prepare": () =>
        json(
          200,
          controlPrepared("inference_key:anthropic", {
            action: "inference.key.remove",
            vendor: "anthropic",
          })
        ),
    })
    const { signed, shown } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "eido prepared another key change, so nothing was signed",
    })
    expect(shown).toStrictEqual([])
  })

  it("reports the gate's reason for a refusal, a cancelled prompt and an ended session", async () => {
    stub("anthropic", {
      "POST /inference/keys/set": () =>
        json(503, { code: "busy", message: "The gate is busy." }),
    })
    const { signed } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "The gate is busy.",
    })
    stub("anthropic")
    stubPasskey(() => Promise.resolve(null))
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "cancelled",
    })
    stub("anthropic", {
      "POST /inference/keys/prepare": () => json(401, {}),
    })
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "expired",
    })
  })

  it("reports an unreachable gate at prepare", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    const { signed } = confirming()
    expect(await setKey(signed, "anthropic", () => KEY)).toStrictEqual({
      kind: "refused",
      reason: "no answer from your Mac",
    })
  })
})
