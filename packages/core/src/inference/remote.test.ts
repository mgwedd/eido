import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
} from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { fence, toMaterial } from "./fence"
import type { RemoteRefusalReason } from "./remote"
import { withoutSecrets } from "../access/text"
import { PLAN_SCHEMA, PLAN_SYSTEM } from "../ask/plan"
import { MERGE_SYSTEM, SECTION_SYSTEM } from "../digest/build"
import {
  RemoteRequestRefusedError,
  createRemoteClient,
  toRemoteRequest,
} from "./remote"
import type { InferenceRequest } from "./types"

const PLAN: InferenceRequest = {
  kind: "ask.plan",
  system: "Plan the search.",
  messages: [
    { role: "user", content: "Today is 2030-06-01.\nQuestion: rent?" },
  ],
}

const REPLY: GateInferenceRemoteReply = {
  text: '{"terms":["rent"]}',
  bucket: "plans",
  vendor: "anthropic",
  model: "model-a",
  inputTokens: 40,
  outputTokens: 9,
}

function fakeGate(reply: GateInferenceRemoteReply = REPLY) {
  const sent: { request: GateInferenceRemoteRequest; signal?: AbortSignal }[] =
    []
  return {
    sent,
    gate: {
      remote(
        request: GateInferenceRemoteRequest,
        opts?: { signal?: AbortSignal }
      ) {
        sent.push({ request, ...(opts?.signal ? { signal: opts.signal } : {}) })
        return Promise.resolve(reply)
      },
    },
  }
}

function refusalOf(request: InferenceRequest): unknown {
  try {
    toRemoteRequest(request, "openai")
  } catch (error) {
    return error
  }
  return undefined
}

describe("the prompts that may leave the Mac", () => {
  // The gate refuses a request that holds a password or a code, its system text included.
  test.each([
    ["ask.plan", PLAN_SYSTEM],
    ["the plan's schema", JSON.stringify(PLAN_SCHEMA)],
    ["a mail section", SECTION_SYSTEM],
    ["merged mail lines", MERGE_SYSTEM],
  ])("%s holds nothing the gate would take for a secret", (_, text) => {
    expect(withoutSecrets(text)).toBe(text)
  })
})

describe("a reply with no token counts", () => {
  test("reports the estimate and does not claim the reply was cut off", async () => {
    const { text, bucket, vendor, model } = REPLY
    const { gate } = fakeGate({ text, bucket, vendor, model })
    const reply = await createRemoteClient(gate)
      .atStep(0, "anthropic")
      .complete({
        ...PLAN,
        maxTokens: 1,
      })
    expect(reply.reportedPromptTokens).toBe(reply.estimatedPromptTokens)
    expect(reply.estimatedPromptTokens).toBeGreaterThan(0)
    expect(reply.finishReason).toBe("stop")
  })
})

describe("toRemoteRequest", () => {
  test("carries the kind, system, plain messages, schema and reply limit", () => {
    expect(
      toRemoteRequest(
        {
          ...PLAN,
          messages: [
            { role: "user", content: "a" },
            { role: "assistant", content: "b" },
          ],
          jsonSchema: { type: "object" },
          maxTokens: 64,
          temperature: 0,
          seed: 7,
        },
        "openai"
      )
    ).toEqual({
      kind: "ask.plan",
      system: "Plan the search.",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      jsonSchema: { type: "object" },
      maxTokens: 64,
      vendor: "openai",
    })
  })

  test("leaves out the schema and the reply limit when the request sets none", () => {
    expect(Object.keys(toRemoteRequest(PLAN, "openai")).sort()).toEqual([
      "kind",
      "messages",
      "system",
      "vendor",
    ])
  })

  test.each([
    [
      "a fenced block",
      {
        ...PLAN,
        messages: [
          {
            role: "user",
            content: [
              "Question: ",
              fence(toMaterial("Pay to IBAN 1234", { source: "mail" })),
            ],
          },
        ],
      },
      "fenced-material",
    ],
    [
      "an array of only plain strings",
      {
        ...PLAN,
        messages: [{ role: "user", content: ["Today is ", "Monday"] }],
      },
      "fenced-material",
    ],
    [
      "a tool definition",
      {
        ...PLAN,
        tools: [{ type: "function", function: { name: "search" } }],
      },
      "tools",
    ],
    [
      "a request for token probabilities",
      { ...PLAN, includeTokenProbabilities: true },
      "token-probabilities",
    ],
    [
      "a tool-role message",
      { ...PLAN, messages: [{ role: "tool", content: "result" }] },
      "tool-message",
    ],
  ] satisfies [string, InferenceRequest, RemoteRefusalReason][])(
    "refuses %s",
    (_name, request, reason) => {
      expect(refusalOf(request)).toMatchObject({
        name: "RemoteRequestRefusedError",
        reason,
      })
    }
  )

  test("names a step after the first and leaves step 0 off the wire", () => {
    expect(toRemoteRequest(PLAN, "openai", 2)).toMatchObject({ step: 2 })
    expect("step" in toRemoteRequest(PLAN, "openai", 0)).toBe(false)
  })

  test("accepts an empty tool list", () => {
    expect(toRemoteRequest({ ...PLAN, tools: [] }, "openai").kind).toBe(
      "ask.plan"
    )
  })
})

describe("createRemoteClient", () => {
  test("sends the gate request and returns the reply as an inference result", async () => {
    const { gate, sent } = fakeGate()
    const result = await createRemoteClient(gate)
      .atStep(0, "anthropic")
      .complete({
        ...PLAN,
        maxTokens: 64,
      })
    expect(sent.map((s) => s.request)).toEqual([
      {
        kind: "ask.plan",
        system: "Plan the search.",
        messages: [
          { role: "user", content: "Today is 2030-06-01.\nQuestion: rent?" },
        ],
        maxTokens: 64,
        vendor: "anthropic",
      },
    ])
    expect(result).toEqual({
      text: '{"terms":["rent"]}',
      // "Plan the search." (16) + "Today is 2030-06-01.\nQuestion: rent?" (36), 3 characters a token.
      estimatedPromptTokens: 18,
      reportedPromptTokens: 40,
      truncationSuspected: false,
      finishReason: "stop",
    })
  })

  test("atStep names the step and its vendor in every call it makes", async () => {
    const { gate, sent } = fakeGate()
    const remote = createRemoteClient(gate)
    await remote.atStep(1, "openai").complete(PLAN)
    await remote.atStep(0, "anthropic").complete(PLAN)
    expect(sent.map((s) => [s.request.step, s.request.vendor])).toEqual([
      [1, "openai"],
      [undefined, "anthropic"],
    ])
  })

  test("reports a reply that used the whole reply limit as length", async () => {
    const { gate } = fakeGate({ ...REPLY, outputTokens: 64 })
    const result = await createRemoteClient(gate)
      .atStep(0, "anthropic")
      .complete({
        ...PLAN,
        maxTokens: 64,
      })
    expect(result.finishReason).toBe("length")
  })

  test("passes the caller's signal to the gate", async () => {
    const { gate, sent } = fakeGate()
    const controller = new AbortController()
    await createRemoteClient(gate)
      .atStep(0, "anthropic")
      .complete(PLAN, { signal: controller.signal })
    expect(sent[0]?.signal).toBe(controller.signal)
  })

  test("sends nothing for a request it refuses", async () => {
    const { gate, sent } = fakeGate()
    await expect(
      createRemoteClient(gate)
        .atStep(0, "anthropic")
        .complete({
          ...PLAN,
          messages: [
            {
              role: "user",
              content: [fence(toMaterial("secret", { source: "mail" }))],
            },
          ],
        })
    ).rejects.toBeInstanceOf(RemoteRequestRefusedError)
    expect(sent).toEqual([])
  })

  test("lets a gate failure reach the caller", async () => {
    const failure = new Error("gate down")
    const client = createRemoteClient({
      remote: () => Promise.reject(failure),
    }).atStep(0, "anthropic")
    await expect(client.complete(PLAN)).rejects.toBe(failure)
  })
})
