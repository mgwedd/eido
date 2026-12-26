import { describe, expect, it } from "vitest"
import {
  INFERENCE_VENDOR_HOSTS,
  validateGateInferenceCapabilities,
  validateGateInferenceRemoteReply,
  validateGateInferenceRemoteRequest,
  validateGateInferenceRoutes,
  validateGateInferenceRoutesCompletion,
  validateGateInferenceRoutesPrepared,
  validateGateInferenceRoutesSaved,
  validateInferenceBucket,
  validateInferenceTaskKind,
} from "./index"

const KIND = "ask.plan"
const bucket = {
  name: "Planning",
  kinds: [KIND],
  maxInputTokens: 1024,
  provider: { vendor: "anthropic", model: "claude-test" },
}
const authorization = {
  id: "approval-1",
  nonce: "A".repeat(43),
  assertion: {
    credentialId: "Y3JlZA",
    authenticatorData: "YXV0aA",
    clientDataJSON: "Y2xpZW50",
    signature: "c2ln",
  },
}

describe("inference task kinds", () => {
  it("accepts every call site named in ADR 0012 and nothing else", () => {
    for (const kind of [
      "ask.plan",
      "ask.answer",
      "ask.settings",
      "ask.route",
      "ask.chat",
      "choice.resolve",
      "conversation.compact",
      "digest.summarize",
      "extraction.fields",
      "extraction.document_type",
      "clean.names",
      "propose.intents",
      "propose.sensitivity",
      "reply.prepare",
      "voice.turn",
    ]) {
      expect(validateInferenceTaskKind(kind).ok, kind).toBe(true)
    }
    expect(validateInferenceTaskKind("ask.planning").ok).toBe(false)
  })
})

describe("inference buckets", () => {
  it("takes the local providers written as strings, for any kind", () => {
    for (const provider of ["local", "apple-on-device"]) {
      expect(
        validateInferenceBucket({
          name: "all",
          kinds: ["ask.answer"],
          provider,
        }).ok,
        provider
      ).toBe(true)
    }
  })

  it("takes a vendor provider with a model", () => {
    expect(validateInferenceBucket(bucket).ok).toBe(true)
  })

  it("refuses a provider that is neither local nor a vendor and model", () => {
    expect(validateInferenceBucket({ ...bucket, provider: "remote" }).ok).toBe(
      false
    )
    expect(
      validateInferenceBucket({ ...bucket, provider: { vendor: "anthropic" } })
        .ok
    ).toBe(false)
    expect(
      validateInferenceBucket({
        ...bucket,
        provider: { vendor: "anthropic", model: "m", apiKey: "k" },
      }).ok
    ).toBe(false)
  })

  it("takes headroomProxy as a boolean on a vendor provider only", () => {
    for (const headroomProxy of [true, false])
      expect(
        validateInferenceBucket({
          ...bucket,
          provider: { vendor: "gemini", model: "m", headroomProxy },
        }).ok
      ).toBe(true)
    for (const headroomProxy of ["true", 1, null])
      expect(
        validateInferenceBucket({
          ...bucket,
          provider: { vendor: "openai", model: "m", headroomProxy },
        }).ok
      ).toBe(false)
    // The string providers cannot carry it: a flag beside them is an unknown bucket key.
    for (const provider of ["local", "apple-on-device"])
      expect(
        validateInferenceBucket({ ...bucket, provider, headroomProxy: true }).ok
      ).toBe(false)
  })

  it("refuses a vendor with no host", () => {
    expect(
      validateInferenceBucket({
        ...bucket,
        provider: { vendor: "mistral", model: "m" },
      }).ok
    ).toBe(false)
  })

  it("refuses a bucket with no kinds, an unknown kind or a non-positive size filter", () => {
    expect(validateInferenceBucket({ ...bucket, kinds: [] }).ok).toBe(false)
    expect(
      validateInferenceBucket({ ...bucket, kinds: ["ask.nothing"] }).ok
    ).toBe(false)
    expect(validateInferenceBucket({ ...bucket, maxInputTokens: 0 }).ok).toBe(
      false
    )
    expect(validateInferenceBucket({ ...bucket, maxInputTokens: 1.5 }).ok).toBe(
      false
    )
  })

  it("takes Proton Mail as the one source, and no other", () => {
    const mail = { ...bucket, kinds: ["digest.summarize"] }
    expect(
      validateInferenceBucket({ ...mail, sources: ["proton-mail"] }).ok
    ).toBe(true)
    for (const sources of [
      [],
      ["gmail"],
      ["messages"],
      ["files"],
      ["proton-mail", "proton-mail"],
      "proton-mail",
    ])
      expect(
        validateInferenceBucket({ ...mail, sources }).ok,
        JSON.stringify(sources)
      ).toBe(false)
    expect(validateInferenceBucket({ ...bucket, source: "mail" }).ok).toBe(
      false
    )
  })
})

describe("bucket escalation steps", () => {
  const vendor = { vendor: "openai", model: "m" }

  it("takes up to two steps, each shaped like a provider", () => {
    expect(validateInferenceBucket({ ...bucket, escalateTo: [] }).ok).toBe(true)
    expect(
      validateInferenceBucket({
        ...bucket,
        escalateTo: [vendor, "apple-on-device"],
      }).ok
    ).toBe(true)
  })

  it("refuses three steps, an unknown provider and a malformed vendor step", () => {
    expect(
      validateInferenceBucket({
        ...bucket,
        escalateTo: ["local", "local", "local"],
      }).ok
    ).toBe(false)
    expect(
      validateInferenceBucket({ ...bucket, escalateTo: ["remote"] }).ok
    ).toBe(false)
    expect(
      validateInferenceBucket({
        ...bucket,
        escalateTo: [{ vendor: "mistral", model: "m" }],
      }).ok
    ).toBe(false)
    expect(
      validateInferenceBucket({
        ...bucket,
        escalateTo: [{ vendor: "openai", model: "m", apiKey: "k" }],
      }).ok
    ).toBe(false)
  })
})

describe("GateInferenceCapabilities", () => {
  const capabilities = {
    remoteEligibleKinds: ["ask.plan"],
    vendors: ["anthropic"],
    protonMailVendors: ["lumo"],
    keys: [{ vendor: "anthropic", set: true }],
    maxBuckets: 16,
    maxEscalationSteps: 2,
  }

  it("takes the documented shape", () => {
    expect(validateGateInferenceCapabilities(capabilities).ok).toBe(true)
  })

  it("refuses a key value, an unknown vendor and an unknown kind", () => {
    expect(
      validateGateInferenceCapabilities({
        ...capabilities,
        keys: [{ vendor: "anthropic", set: true, key: "k" }],
      }).ok
    ).toBe(false)
    expect(
      validateGateInferenceCapabilities({
        ...capabilities,
        keys: [{ vendor: "mistral", set: true }],
      }).ok
    ).toBe(false)
    expect(
      validateGateInferenceCapabilities({
        ...capabilities,
        remoteEligibleKinds: ["ask.nothing"],
      }).ok
    ).toBe(false)
  })
})

describe("the vendor host constant", () => {
  it("names one host per vendor, as ADR 0012 decision 6 lists them", () => {
    expect(INFERENCE_VENDOR_HOSTS).toEqual({
      anthropic: "api.anthropic.com",
      openai: "api.openai.com",
      gemini: "generativelanguage.googleapis.com",
      lumo: "lumo-api.proton.me",
    })
  })

  it("is the same vendor set the bucket schema accepts", () => {
    for (const vendor of Object.keys(INFERENCE_VENDOR_HOSTS)) {
      expect(
        validateInferenceBucket({ ...bucket, provider: { vendor, model: "m" } })
          .ok,
        vendor
      ).toBe(true)
    }
  })

  it("cannot be changed at run time", () => {
    expect(Object.isFrozen(INFERENCE_VENDOR_HOSTS)).toBe(true)
  })
})

describe("the bucket list", () => {
  it("takes an empty list: no assignment means local", () => {
    expect(validateGateInferenceRoutes({ buckets: [] }).ok).toBe(true)
  })

  it("refuses a list over 16 buckets and a missing buckets key", () => {
    expect(
      validateGateInferenceRoutes({
        buckets: Array.from({ length: 17 }, (_, i) => ({
          ...bucket,
          name: `b${i}`,
        })),
      }).ok
    ).toBe(false)
    expect(validateGateInferenceRoutes({}).ok).toBe(false)
  })

  it("refuses an unknown top-level key", () => {
    expect(validateGateInferenceRoutes({ buckets: [], key: "x" }).ok).toBe(
      false
    )
  })
})

describe("the signed change shapes", () => {
  const prepared = {
    id: "approval-1",
    purpose: "policy.set",
    target: "inference-routes",
    payloadHash: "a".repeat(64),
    nonce: "A".repeat(43),
    challenge: "B".repeat(43),
    routes: { buckets: [bucket] },
  }

  it("prepared carries the list and names target inference-routes", () => {
    expect(validateGateInferenceRoutesPrepared(prepared).ok).toBe(true)
    expect(
      validateGateInferenceRoutesPrepared({
        ...prepared,
        target: "sensitivity",
      }).ok
    ).toBe(false)
  })

  it("completion carries the list and the authorization", () => {
    expect(
      validateGateInferenceRoutesCompletion({
        routes: { buckets: [bucket] },
        authorization,
      }).ok
    ).toBe(true)
    expect(
      validateGateInferenceRoutesCompletion({ routes: { buckets: [] } }).ok
    ).toBe(false)
  })

  it("saved is exactly saved true", () => {
    expect(validateGateInferenceRoutesSaved({ saved: true }).ok).toBe(true)
    expect(validateGateInferenceRoutesSaved({ saved: false }).ok).toBe(false)
  })
})

describe("the remote call shapes", () => {
  const request = {
    kind: KIND,
    system: "Plan the question.",
    messages: [{ role: "user", content: "What is due today?" }],
    vendor: "openai",
  }

  it("takes a request with the required fields and the optional ones", () => {
    expect(validateGateInferenceRemoteRequest(request).ok).toBe(true)
    expect(
      validateGateInferenceRemoteRequest({
        ...request,
        jsonSchema: { type: "object" },
        maxTokens: 256,
      }).ok
    ).toBe(true)
  })

  it("refuses a request that names no vendor the gate may call", () => {
    for (const vendor of [undefined, "someone-else"])
      expect(
        validateGateInferenceRemoteRequest({ ...request, vendor }).ok
      ).toBe(false)
  })

  it("takes a step from 0 to 2 and refuses one outside a chain of three providers", () => {
    for (const step of [0, 1, 2])
      expect(validateGateInferenceRemoteRequest({ ...request, step }).ok).toBe(
        true
      )
    for (const step of [-1, 3, 1.5, "1"])
      expect(validateGateInferenceRemoteRequest({ ...request, step }).ok).toBe(
        false
      )
  })

  it("refuses a message that is not a plain string, so fenced parts cannot be sent", () => {
    expect(
      validateGateInferenceRemoteRequest({
        ...request,
        messages: [{ role: "user", content: [{ fenced: "x" }] }],
      }).ok
    ).toBe(false)
  })

  it("refuses an empty message list, an unknown kind and a system role message", () => {
    expect(
      validateGateInferenceRemoteRequest({ ...request, messages: [] }).ok
    ).toBe(false)
    expect(
      validateGateInferenceRemoteRequest({ ...request, kind: "other" }).ok
    ).toBe(false)
    expect(
      validateGateInferenceRemoteRequest({
        ...request,
        messages: [{ role: "system", content: "x" }],
      }).ok
    ).toBe(false)
  })

  it("takes a reply with token counts and refuses a negative count", () => {
    const reply = {
      text: "{}",
      bucket: "Planning",
      vendor: "openai",
      model: "m",
      inputTokens: 10,
      outputTokens: 2,
    }
    expect(validateGateInferenceRemoteReply(reply).ok).toBe(true)
    expect(
      validateGateInferenceRemoteReply({ ...reply, inputTokens: -1 }).ok
    ).toBe(false)
    // Lumo's API does not document usage counts, so a reply may leave them out.
    const { text, bucket: name, vendor, model } = reply
    expect(
      validateGateInferenceRemoteReply({ text, bucket: name, vendor, model }).ok
    ).toBe(true)
  })

  it("takes a Proton mail origin with names, and no other source", () => {
    const mail = {
      ...request,
      kind: "digest.summarize",
      origin: { source: "proton-mail", names: ["Dana Example"] },
    }
    expect(validateGateInferenceRemoteRequest(mail).ok).toBe(true)
    for (const origin of [
      { source: "gmail", names: [] },
      { source: "proton-mail" },
      { source: "proton-mail", names: [""] },
      { source: "proton-mail", names: [], vendor: "lumo" },
    ])
      expect(
        validateGateInferenceRemoteRequest({ ...mail, origin }).ok,
        JSON.stringify(origin)
      ).toBe(false)
  })
})
