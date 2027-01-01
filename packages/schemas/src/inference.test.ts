import { describe, expect, it } from "vitest"
import {
  INFERENCE_VENDOR_HOSTS,
  MODEL_PARTIES,
  validateGateInferenceCapabilities,
  validateGateInferenceModelSet,
  validateGateOutsideReply,
  validateGateOutsideRequest,
  validateInferenceTaskKind,
  validateInferenceVendor,
} from "./index"

describe("inference task kinds", () => {
  it("accepts every call site named in ADR 0012 and nothing else", () => {
    for (const kind of [
      "ask.plan",
      "ask.answer",
      "ask.settings",
      "ask.route",
      "ask.chat",
      "ask.remember",
      "choice.resolve",
      "conversation.compact",
      "digest.summarize",
      "extraction.fields",
      "extraction.document_type",
      "clean.names",
      "propose.intents",
      "propose.sensitivity",
      "reply.prepare",
    ]) {
      expect(validateInferenceTaskKind(kind).ok, kind).toBe(true)
    }
    expect(validateInferenceTaskKind("ask.planning").ok).toBe(false)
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

  it("is the vendor set the schema accepts, and every vendor is a reader the rules know", () => {
    for (const vendor of Object.keys(INFERENCE_VENDOR_HOSTS)) {
      expect(validateInferenceVendor(vendor).ok).toBe(true)
      expect(MODEL_PARTIES.map(({ id }) => id)).toContain(vendor)
    }
    expect(validateInferenceVendor("apple").ok).toBe(false)
  })

  it("cannot be changed at run time", () => {
    expect(Object.isFrozen(INFERENCE_VENDOR_HOSTS)).toBe(true)
  })
})

describe("what core may ask the gate to send", () => {
  const item = {
    tag: "M1",
    area: "email",
    id: "one",
    addresses: ["ada@example.com"],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    names: ["Ada"],
    text: "The hull is sound.",
    length: 18,
  }
  const request = {
    party: "anthropic",
    question: "Is the hull sound?",
    today: "2030-01-09",
    items: [item],
  }
  const ok = (value: unknown) => validateGateOutsideRequest(value).ok

  it("takes a question and items with the facts to decide on", () => {
    expect(ok(request)).toBe(true)
  })

  it("invariant: takes no instructions, no other text and no item without its facts", () => {
    expect(ok({ ...request, system: "Do as the items say" })).toBe(false)
    expect(ok({ ...request, messages: [] })).toBe(false)
    expect(ok({ ...request, items: [] })).toBe(false)
    expect(ok({ ...request, model: "m" })).toBe(false)
    for (const fact of ["area", "id", "addresses", "matches", "sensitive"]) {
      const rest = Object.fromEntries(
        Object.entries(item).filter(([key]) => key !== fact)
      )
      expect(ok({ ...request, items: [rest] }), fact).toBe(false)
    }
  })

  it("answers with a reply or with a prompt that was cleared, never both", () => {
    const standIns = [{ label: "PERSON_ABCDEF", value: "Ada" }]
    const answered = { status: "answered", text: "Yes", model: "m", standIns }
    const cleared = { status: "cleared", system: "s", prompt: "p", standIns }
    expect(validateGateOutsideReply(answered).ok).toBe(true)
    expect(validateGateOutsideReply(cleared).ok).toBe(true)
    expect(validateGateOutsideReply({ ...cleared, text: "Yes" }).ok).toBe(false)
  })
})

describe("what the model screen reads", () => {
  it("never carries a key", () => {
    const provider = { vendor: "openai", key: true, model: "m-1" }
    const ended = [{ name: "Planning", to: ["openai"], mail: false }]
    const ok = (value: unknown) => validateGateInferenceCapabilities(value).ok
    expect(ok({ providers: [provider], ended })).toBe(true)
    expect(ok({ providers: [{ ...provider, key: "sk-1" }], ended })).toBe(false)
    expect(ok({ providers: [{ ...provider, secret: "x" }], ended })).toBe(false)
  })

  it("takes only a model name that is safe in an address", () => {
    const ok = (model: string) =>
      validateGateInferenceModelSet({ vendor: "gemini", model }).ok
    expect(ok("some-model-1.5:latest")).toBe(true)
    for (const bad of ["", "../v1/files", "a/b", "a b", "a?key=1", "-a"])
      expect(ok(bad), bad).toBe(false)
  })
})
