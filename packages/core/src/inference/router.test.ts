import { GateRequestError, GateUnavailableError } from "@eido/gate"
import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
  InferenceBucket,
  InferenceTaskKind,
} from "@eido/schemas"
import { afterEach, describe, expect, test, vi } from "vitest"
import { AppleDeclinedError } from "./apple"
import { fence, toMaterial } from "./fence"
import { createRemoteClient } from "./remote"
import { createRoutedClient, matchBucket } from "./router"
import type { RoutedClientDeps } from "./router"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "./types"

afterEach(() => {
  vi.useRealTimers()
})

const ALL_KINDS: InferenceTaskKind[] = [
  "ask.plan",
  "ask.answer",
  "conversation.compact",
  "digest.summarize",
  "extraction.fields",
  "extraction.document_type",
  "propose.intents",
  "propose.sensitivity",
  "reply.prepare",
]

const ANTHROPIC = { vendor: "anthropic", model: "model-a" } as const

function bucket(
  kinds: InferenceTaskKind[],
  extra: Partial<InferenceBucket> = {}
): InferenceBucket {
  return { name: "plans", kinds, provider: ANTHROPIC, ...extra }
}

function request(
  kind: InferenceTaskKind,
  content: InferenceRequest["messages"][number]["content"] = "Question: rent?"
): InferenceRequest {
  return { kind, system: "S", messages: [{ role: "user", content }] }
}

function result(text: string): InferenceResult {
  return {
    text,
    estimatedPromptTokens: 1,
    reportedPromptTokens: 1,
    truncationSuspected: false,
    finishReason: "stop",
  }
}

/** A model client that records the requests it got and answers `text`. */
function recorder(text: string) {
  const requests: InferenceRequest[] = []
  const client: ModelClient = {
    complete(req) {
      requests.push(req)
      return Promise.resolve(result(text))
    },
  }
  return { client, requests }
}

type RemoteStep = (
  request: GateInferenceRemoteRequest,
  opts?: CompleteOptions
) => Promise<GateInferenceRemoteReply>

/** A fake gate: serves `buckets`, and answers `remote` calls with `step`. */
function fakeGate(
  buckets: InferenceBucket[],
  step: RemoteStep = () =>
    Promise.resolve({
      text: "remote text",
      bucket: "plans",
      vendor: "anthropic",
      model: "model-a",
      inputTokens: 10,
      outputTokens: 2,
    })
) {
  const sent: GateInferenceRemoteRequest[] = []
  let current = buckets
  let reads = 0
  return {
    sent,
    reads: () => reads,
    set: (next: InferenceBucket[]) => {
      current = next
    },
    gate: {
      routes: (): Promise<GateInferenceRoutes> => {
        reads += 1
        return Promise.resolve({ buckets: current })
      },
      remote: (req: GateInferenceRemoteRequest, opts?: CompleteOptions) => {
        sent.push(req)
        return step(req, opts)
      },
    },
  }
}

function setup(
  buckets: InferenceBucket[],
  step?: RemoteStep,
  extra: Partial<RoutedClientDeps> = {}
) {
  const local = recorder("local text")
  const gate = fakeGate(buckets, step)
  const logs: { event: string; fields: Record<string, string> }[] = []
  const client = createRoutedClient({
    local: local.client,
    remote: createRemoteClient(gate.gate),
    routes: () => gate.gate.routes(),
    log: (event, fields = {}) => logs.push({ event, fields: { ...fields } }),
    ...extra,
  })
  return { client, local, gate, logs }
}

describe("a Proton mail summary (ADR 0012, Lumo amendment)", () => {
  const LUMO = { vendor: "lumo", model: "lumo-example" } as const
  const mailBucket = bucket(["digest.summarize"], {
    name: "proton mail",
    sources: ["proton-mail"],
    provider: LUMO,
  })
  const material = [
    fence(toMaterial("The roof quote came in.", { source: "mail", ref: "m1" })),
    "\n\nSummarize.",
  ]
  const mail: InferenceRequest = {
    ...request("digest.summarize", material),
    origin: { source: "proton-mail", names: ["Dana Example"] },
  }

  test("goes to the gate from the signed bucket, with its text inside one boundary and its names beside it", async () => {
    const { client, local, gate } = setup([mailBucket])
    expect((await client.complete(mail)).text).toBe("remote text")
    expect(local.requests).toEqual([])
    const [sent] = gate.sent
    expect(sent?.origin).toEqual({
      source: "proton-mail",
      names: ["Dana Example"],
    })
    expect(sent?.messages[0]?.content).toMatch(
      /^<material id="([0-9a-f]{32})" source="mail" ref="m1">\nThe roof quote came in\.\n<\/material id="\1">\n\nSummarize\.$/
    )
  })

  test("draws a fresh boundary for each request, so mail cannot forge one", async () => {
    const { client, gate } = setup([mailBucket])
    await client.complete(mail)
    await client.complete(mail)
    const [first, second] = gate.sent.map((r) => r.messages[0]?.content)
    expect(first).not.toBe(second)
  })

  test("runs locally when it has no origin, even with the bucket signed", async () => {
    const { client, local, gate } = setup([mailBucket])
    const unnamed = request("digest.summarize", material)
    expect((await client.complete(unnamed)).text).toBe("local text")
    expect(local.requests).toHaveLength(1)
    expect(gate.sent).toEqual([])
  })

  test("runs locally with no bucket, or with a vendor bucket not signed for its source", async () => {
    const unsourced = bucket(["digest.summarize"], { provider: LUMO })
    for (const buckets of [[], [unsourced], [bucket(["digest.summarize"])]]) {
      const { client, gate } = setup(buckets)
      expect((await client.complete(mail)).text).toBe("local text")
      expect(gate.sent).toEqual([])
    }
  })

  test.each(ALL_KINDS.filter((kind) => kind !== "digest.summarize"))(
    "an origin does not let %s carry material off the Mac",
    async (kind) => {
      const { client, gate } = setup([
        bucket([kind]),
        { ...mailBucket, kinds: [kind] },
      ])
      expect((await client.complete({ ...mail, kind })).text).toBe("local text")
      expect(gate.sent).toEqual([])
    }
  )

  test("falls back to the local model when the gate refuses", async () => {
    const { client, local, logs } = setup([mailBucket], () =>
      Promise.reject(new GateRequestError(403, "remote_refused", "stays local"))
    )
    expect((await client.complete(mail)).text).toBe("local text")
    expect(local.requests).toEqual([mail])
    expect(logs.map((entry) => entry.event)).toEqual([
      "inference.fallback_local",
    ])
  })
})

describe("with no bucket", () => {
  test.each(ALL_KINDS)(
    "%s runs locally and the remote client is not called",
    async (kind) => {
      const { client, local, gate } = setup([])
      const reply = await client.complete(request(kind))
      expect(reply.text).toBe("local text")
      expect(local.requests.map((r) => r.kind)).toEqual([kind])
      expect(gate.sent).toEqual([])
    }
  )

  test("a bucket for another kind leaves the request local", async () => {
    const { client, gate } = setup([bucket(["ask.plan"])])
    expect((await client.complete(request("ask.answer"))).text).toBe(
      "local text"
    )
    expect(gate.sent).toEqual([])
  })

  test("an unreadable bucket list means local", async () => {
    const local = recorder("local text")
    const sent: unknown[] = []
    const logs: string[] = []
    const client = createRoutedClient({
      local: local.client,
      remote: createRemoteClient({
        remote: () => Promise.reject(new Error("must not run")),
      }),
      routes: () => {
        sent.push("read")
        return Promise.reject(new GateUnavailableError("socket gone"))
      },
      log: (event, fields) => logs.push(`${event} ${fields?.["reason"] ?? ""}`),
    })
    expect((await client.complete(request("ask.plan"))).text).toBe("local text")
    expect(sent).toEqual(["read"])
    expect(logs).toEqual(["inference.routes_unreadable GateUnavailableError"])
  })
})

describe("with a bucket", () => {
  test("the assigned kind goes through the gate and the others stay local", async () => {
    const { client, local, gate } = setup([bucket(["ask.plan"])])
    const plan = await client.complete(request("ask.plan"))
    const answer = await client.complete(request("ask.answer"))
    expect(plan.text).toBe("remote text")
    expect(answer.text).toBe("local text")
    expect(gate.sent.map((r) => r.kind)).toEqual(["ask.plan"])
    expect(local.requests.map((r) => r.kind)).toEqual(["ask.answer"])
  })

  test("the first matching bucket wins, and a local provider keeps the request here", async () => {
    const { client, gate } = setup([
      bucket(["ask.plan"], { name: "keep", provider: "local" }),
      bucket(["ask.plan"]),
    ])
    expect((await client.complete(request("ask.plan"))).text).toBe("local text")
    expect(gate.sent).toEqual([])
  })

  test("the bucket list is read for every request", async () => {
    const { client, gate } = setup([])
    await client.complete(request("ask.plan"))
    gate.set([bucket(["ask.plan"])])
    const second = await client.complete(request("ask.plan"))
    expect(second.text).toBe("remote text")
    expect(gate.reads()).toBe(2)
  })

  test("a request over maxInputTokens runs locally and one within it goes remote", async () => {
    // 3 characters estimate to 1 token: "S" plus 300 characters is 101 tokens.
    const long = "x".repeat(300)
    const { client, gate } = setup([
      bucket(["ask.plan"], { maxInputTokens: 50 }),
    ])
    expect((await client.complete(request("ask.plan", long))).text).toBe(
      "local text"
    )
    expect((await client.complete(request("ask.plan", "short"))).text).toBe(
      "remote text"
    )
    expect(gate.sent.map((r) => r.messages[0]?.content)).toEqual(["short"])
  })

  test("a bucket whose size filter fails passes the request to the next bucket", async () => {
    const { client, gate } = setup([
      bucket(["ask.plan"], {
        name: "small",
        maxInputTokens: 5,
        provider: "local",
      }),
      bucket(["ask.plan"], { name: "any" }),
    ])
    expect(
      (await client.complete(request("ask.plan", "x".repeat(300)))).text
    ).toBe("remote text")
    expect(gate.sent).toHaveLength(1)
  })
})

describe("fenced material", () => {
  test("never goes remote, even when a forged bucket assigns its kind to a vendor", async () => {
    const { client, local, gate, logs } = setup([bucket(ALL_KINDS)])
    const fenced = request("ask.answer", [
      "Question: ",
      fence(toMaterial("Pay to IBAN 0000", { source: "mail" })),
    ])
    const reply = await client.complete(fenced)
    expect(reply.text).toBe("local text")
    expect(gate.sent).toEqual([])
    expect(local.requests).toEqual([fenced])
    expect(logs).toEqual([
      {
        event: "inference.fallback_local",
        fields: {
          kind: "ask.answer",
          bucket: "plans",
          provider: "remote",
          reason: "fenced-material",
        },
      },
    ])
  })
})

describe("a remote failure", () => {
  // The gate's refusals and a vendor failure, as GateRequestError(status, code, message).
  test.each([
    ["the kind is not eligible", 403, "kind_not_eligible"],
    ["no bucket assigns it", 403, "not_assigned"],
    ["no key is stored", 409, "no_vendor_key"],
    ["the text is over the size limit", 413, "input_too_large"],
    ["the bucket's token limit is exceeded", 413, "over_max_input_tokens"],
    ["the rate limit is used up", 429, "rate_limited"],
    ["the text matched the sensitivity check", 422, "sensitive"],
    ["the control state is unverified", 503, "control_state_unverified"],
    ["the vendor refused the call", 502, "vendor_error"],
  ])("runs locally when %s", async (_name, status, code) => {
    const { client, local, gate, logs } = setup([bucket(["ask.plan"])], () =>
      Promise.reject(new GateRequestError(status, code, "refused"))
    )
    const reply = await client.complete(request("ask.plan"))
    expect(reply.text).toBe("local text")
    expect(gate.sent).toHaveLength(1)
    expect(local.requests).toHaveLength(1)
    expect(logs).toEqual([
      {
        event: "inference.fallback_local",
        fields: {
          kind: "ask.plan",
          bucket: "plans",
          provider: "remote",
          reason: code,
        },
      },
    ])
  })

  test("runs locally when the gate is unreachable", async () => {
    const { client, logs } = setup([bucket(["ask.plan"])], () =>
      Promise.reject(new GateUnavailableError("socket gone"))
    )
    expect((await client.complete(request("ask.plan"))).text).toBe("local text")
    expect(logs[0]?.fields["reason"]).toBe("GateUnavailableError")
  })

  test("runs locally when the remote call times out, and cancels it", async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const { client, logs } = setup(
      [bucket(["ask.plan"])],
      (_req, opts) => {
        signal = opts?.signal
        return new Promise(() => undefined)
      },
      { remoteTimeoutMs: 5_000 }
    )
    const pending = client.complete(request("ask.plan"))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).text).toBe("local text")
    expect(signal?.aborted).toBe(true)
    expect(logs[0]?.fields["reason"]).toBe("RemoteTimeoutError")
  })

  test("logs the kind, bucket and reason, never the prompt or the error message", async () => {
    const { client, logs } = setup([bucket(["ask.plan"])], () =>
      Promise.reject(
        new GateRequestError(502, "vendor_error", "echo: private rent question")
      )
    )
    await client.complete(request("ask.plan", "private rent question"))
    expect(JSON.stringify(logs)).not.toContain("private")
  })

  test("a caller that aborted gets the abort, not a second run", async () => {
    const controller = new AbortController()
    const { client, local } = setup([bucket(["ask.plan"])], () => {
      controller.abort()
      return Promise.reject(new DOMException("aborted", "AbortError"))
    })
    await expect(
      client.complete(request("ask.plan"), { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(local.requests).toEqual([])
  })

  test("an error from the local provider is not caught", async () => {
    const failure = new Error("local down")
    const client = createRoutedClient({
      local: { complete: () => Promise.reject(failure) },
      remote: createRemoteClient({
        remote: () => Promise.reject(new Error("must not run")),
      }),
      routes: () => Promise.resolve({ buckets: [] }),
    })
    await expect(client.complete(request("ask.plan"))).rejects.toBe(failure)
  })
})

describe("the Apple on-device slot", () => {
  const APPLE = bucket(["propose.sensitivity"], {
    name: "apple",
    provider: "apple-on-device",
  })

  test("a bucket naming it runs locally while the provider is not built", async () => {
    const { client, local, gate } = setup([APPLE])
    expect((await client.complete(request("propose.sensitivity"))).text).toBe(
      "local text"
    )
    expect(local.requests).toHaveLength(1)
    expect(gate.sent).toEqual([])
  })

  test("a provider in the slot answers the bucket's kinds, never the remote client", async () => {
    const apple = recorder("apple text")
    const { client, local, gate } = setup([APPLE], undefined, {
      apple: apple.client,
    })
    expect((await client.complete(request("propose.sensitivity"))).text).toBe(
      "apple text"
    )
    expect(apple.requests).toHaveLength(1)
    expect(local.requests).toEqual([])
    expect(gate.sent).toEqual([])
  })

  test("a provider that fails falls back to local", async () => {
    const { client, local, logs } = setup([APPLE], undefined, {
      apple: { complete: () => Promise.reject(new Error("model unavailable")) },
    })
    expect((await client.complete(request("propose.sensitivity"))).text).toBe(
      "local text"
    )
    expect(local.requests).toHaveLength(1)
    expect(logs[0]?.fields["provider"]).toBe("apple-on-device")
  })
})

describe("a request the Apple model declines", () => {
  const APPLE_ANSWERS = bucket(["ask.answer"], {
    name: "apple",
    provider: "apple-on-device",
  })
  const fenced = request("ask.answer", [
    "Question: ",
    fence(toMaterial("The rent is due Friday.", { source: "mail" })),
  ])
  const declines: ModelClient = {
    complete: () => Promise.reject(new AppleDeclinedError("fenced_input")),
  }

  /** A local model that writes `pieces`, one every `everyMs`, unless it is aborted. */
  function slowLocal(pieces: string[], everyMs: number) {
    let calls = 0
    const client: ModelClient = {
      async complete(_req, opts) {
        calls += 1
        for (const piece of pieces) {
          await new Promise((resolve) => setTimeout(resolve, everyMs))
          opts?.signal?.throwIfAborted()
          opts?.onText?.(piece)
        }
        return result(pieces.join(""))
      },
    }
    return { client, calls: () => calls }
  }

  test("streams from the local model, each piece once", async () => {
    vi.useFakeTimers()
    const local = slowLocal(["The rent ", "is due ", "Friday."], 10)
    const { client } = setup([APPLE_ANSWERS], undefined, {
      apple: declines,
      local: local.client,
    })
    const heard: string[] = []
    const pending = client.complete(fenced, { onText: (t) => heard.push(t) })
    await vi.advanceTimersByTimeAsync(20)
    expect(heard).toEqual(["The rent ", "is due "])
    await vi.advanceTimersByTimeAsync(10)
    expect((await pending).text).toBe("The rent is due Friday.")
    expect(heard).toEqual(["The rent ", "is due ", "Friday."])
  })

  test("a local run longer than the provider's time limit is neither cut off nor run twice", async () => {
    vi.useFakeTimers()
    const local = slowLocal(["a", "b", "c"], 20_000)
    const { client, logs } = setup([APPLE_ANSWERS], undefined, {
      apple: declines,
      local: local.client,
      remoteTimeoutMs: 30_000,
    })
    const pending = client.complete(fenced)
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await pending).text).toBe("abc")
    expect(local.calls()).toBe(1)
    expect(logs).toEqual([])
  })

  test("an unusable local reply is returned as it is: local does not run again and no vendor is asked", async () => {
    const { client, local, gate } = setup(
      [
        bucket(["ask.plan"], {
          provider: "apple-on-device",
          escalateTo: [ANTHROPIC],
        }),
      ],
      undefined,
      { apple: declines }
    )
    const reply = await client.complete({
      ...request("ask.plan"),
      jsonSchema: { type: "object" },
    })
    expect(reply.text).toBe("local text")
    expect(local.requests).toHaveLength(1)
    expect(gate.sent).toEqual([])
  })
})

describe("text streamed by a step that then fails", () => {
  const APPLE = bucket(["ask.answer"], { provider: "apple-on-device" })
  const writing = (pieces: string[], end: () => Promise<InferenceResult>) =>
    ({
      complete: (_req, opts) => {
        for (const piece of pieces) opts?.onText?.(piece)
        return end()
      },
    }) satisfies ModelClient

  async function heardWith(first: string[], second: string[]) {
    const heard: string[] = []
    const { client } = setup([APPLE], undefined, {
      apple: writing(first, () => Promise.reject(new Error("broke off"))),
      local: writing(second, () => Promise.resolve(result(second.join("")))),
    })
    const reply = await client.complete(request("ask.answer"), {
      onText: (t) => heard.push(t),
    })
    return { heard, reply: reply.text }
  }

  test("is not repeated by the fallback, which goes on where the text stopped", async () => {
    expect(
      await heardWith(["The rent "], ["The ", "rent is ", "due."])
    ).toEqual({
      heard: ["The rent ", "is ", "due."],
      reply: "The rent is due.",
    })
  })

  test("is left as it is when the fallback writes something else; the reply replaces it", async () => {
    expect(await heardWith(["Perhaps "], ["The rent ", "is due."])).toEqual({
      heard: ["Perhaps "],
      reply: "The rent is due.",
    })
  })

  test("is not heard once the step has timed out", async () => {
    vi.useFakeTimers()
    const heard: string[] = []
    const { client } = setup([APPLE], undefined, {
      apple: {
        complete: (_req, opts) =>
          new Promise(() => {
            setTimeout(() => opts?.onText?.("late"), 40_000)
          }),
      },
      local: writing(["now"], () => Promise.resolve(result("now"))),
    })
    const pending = client.complete(request("ask.answer"), {
      onText: (t) => heard.push(t),
    })
    await vi.advanceTimersByTimeAsync(50_000)
    await pending
    expect(heard).toEqual(["now"])
  })
})

describe("escalation across provider steps", () => {
  const CHAIN = bucket(["ask.plan"], { escalateTo: ["apple-on-device"] })
  const SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["wants"],
    properties: { wants: { type: "string", enum: ["count", "find"] } },
  }
  const GOOD = '{"wants":"find"}'

  function planRequest(): InferenceRequest {
    return { ...request("ask.plan"), jsonSchema: SCHEMA }
  }

  function remoteReplying(text: string): RemoteStep {
    return () =>
      Promise.resolve({
        text,
        bucket: "plans",
        vendor: "anthropic",
        model: "model-a",
        inputTokens: 10,
        outputTokens: 2,
      })
  }

  /** Vendor, then Apple, then local; `apple` answers `appleText`. */
  function chain(step: RemoteStep, appleText = GOOD) {
    const apple = recorder(appleText)
    const rig = setup([CHAIN], step, { apple: apple.client })
    return { ...rig, apple }
  }

  test("an error from the first step goes to the next step with the same request", async () => {
    const { client, apple, local, logs } = chain(() =>
      Promise.reject(new GateRequestError(502, "vendor_error", "down"))
    )
    const req = planRequest()
    expect((await client.complete(req)).text).toBe(GOOD)
    expect(apple.requests).toEqual([req])
    expect(local.requests).toEqual([])
    expect(logs).toEqual([
      {
        event: "inference.escalate",
        fields: {
          kind: "ask.plan",
          bucket: "plans",
          provider: "remote",
          reason: "vendor_error",
          next: "apple-on-device",
        },
      },
    ])
  })

  test("a timeout goes to the next step and cancels the slow one", async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const { client, apple, logs } = chain((_req, opts) => {
      signal = opts?.signal
      return new Promise(() => undefined)
    })
    // The fake timers must be on before the router starts its own timer.
    const pending = client.complete(planRequest())
    await vi.advanceTimersByTimeAsync(30_000)
    expect((await pending).text).toBe(GOOD)
    expect(signal?.aborted).toBe(true)
    expect(apple.requests).toHaveLength(1)
    expect(logs[0]?.fields["reason"]).toBe("RemoteTimeoutError")
  })

  test("a refusal goes to the next step", async () => {
    const { client, apple, logs } = chain(() =>
      Promise.reject(new GateRequestError(403, "not_assigned", "refused"))
    )
    expect((await client.complete(planRequest())).text).toBe(GOOD)
    expect(apple.requests).toHaveLength(1)
    expect(logs[0]?.fields["reason"]).toBe("not_assigned")
  })

  test("an empty reply goes to the next step", async () => {
    const { client, apple, logs } = chain(remoteReplying("  \n"))
    expect((await client.complete(planRequest())).text).toBe(GOOD)
    expect(apple.requests).toHaveLength(1)
    expect(logs[0]?.fields["reason"]).toBe("empty_reply")
  })

  test("a reply that is not valid JSON goes to the next step", async () => {
    const { client, apple, logs } = chain(remoteReplying("Sure! wants: find"))
    expect((await client.complete(planRequest())).text).toBe(GOOD)
    expect(apple.requests).toHaveLength(1)
    expect(logs[0]?.fields["reason"]).toBe("invalid_json")
  })

  test("a reply that fails the request's schema goes to the next step", async () => {
    const { client, apple, logs } = chain(remoteReplying('{"wants":"guess"}'))
    expect((await client.complete(planRequest())).text).toBe(GOOD)
    expect(apple.requests).toHaveLength(1)
    expect(logs[0]?.fields["reason"]).toBe("schema_mismatch")
  })

  test("a reply that satisfies the schema stays with the first step", async () => {
    const { client, apple, local, gate } = chain(
      remoteReplying('{"wants":"count"}')
    )
    expect((await client.complete(planRequest())).text).toBe(
      '{"wants":"count"}'
    )
    expect(gate.sent).toHaveLength(1)
    expect(apple.requests).toEqual([])
    expect(local.requests).toEqual([])
  })

  test("free text is not checked as JSON when the request has no schema", async () => {
    const { client, apple } = chain(remoteReplying("The rent is due Friday."))
    expect((await client.complete(request("ask.plan"))).text).toBe(
      "The rent is due Friday."
    )
    expect(apple.requests).toEqual([])
  })

  test("each step that fails hands over in order, and local answers last", async () => {
    const { client, apple, local, logs } = chain(
      remoteReplying("not json"),
      "also not json"
    )
    // The final local step is not checked: it is the answer.
    expect((await client.complete(planRequest())).text).toBe("local text")
    expect(apple.requests).toHaveLength(1)
    expect(local.requests).toHaveLength(1)
    expect(
      logs.map((l) => [l.event, l.fields["provider"], l.fields["next"]])
    ).toEqual([
      ["inference.escalate", "remote", "apple-on-device"],
      ["inference.fallback_local", "apple-on-device", undefined],
    ])
  })

  test("an empty Apple slot is skipped and the vendor failure ends on local", async () => {
    const { client, local } = setup([CHAIN], () =>
      Promise.reject(new GateRequestError(502, "vendor_error", "down"))
    )
    expect((await client.complete(planRequest())).text).toBe("local text")
    expect(local.requests).toHaveLength(1)
  })

  test("a chain that ends on local calls it once", async () => {
    const { client, local } = setup(
      [bucket(["ask.plan"], { escalateTo: ["local"] })],
      remoteReplying("")
    )
    expect((await client.complete(planRequest())).text).toBe("local text")
    expect(local.requests).toHaveLength(1)
  })

  test("a local step before other steps is checked like any step", async () => {
    const apple = recorder(GOOD)
    const localCalls: InferenceRequest[] = []
    const client = createRoutedClient({
      local: {
        complete: (req) => {
          localCalls.push(req)
          return Promise.resolve(result("garbage"))
        },
      },
      remote: createRemoteClient({
        remote: () => Promise.reject(new Error("must not run")),
      }),
      apple: apple.client,
      routes: () =>
        Promise.resolve({
          buckets: [
            bucket(["ask.plan"], {
              provider: "local",
              escalateTo: ["apple-on-device"],
            }),
          ],
        }),
    })
    expect((await client.complete(planRequest())).text).toBe(GOOD)
    expect(apple.requests).toHaveLength(1)
    // Local ran first and Apple answered; the implicit last step did not run a second time.
    expect(localCalls).toHaveLength(1)
  })

  test("the local step's own error is thrown, not swallowed", async () => {
    const failure = new Error("local down")
    const client = createRoutedClient({
      local: { complete: () => Promise.reject(failure) },
      remote: createRemoteClient(
        fakeGate([CHAIN], () =>
          Promise.reject(new GateRequestError(502, "vendor_error", "down"))
        ).gate
      ),
      routes: () => Promise.resolve({ buckets: [CHAIN] }),
    })
    await expect(client.complete(planRequest())).rejects.toBe(failure)
  })

  describe("a caller abort", () => {
    test("during a step is rethrown and no later step runs", async () => {
      const controller = new AbortController()
      const { client, apple, local } = chain(() => {
        controller.abort()
        return Promise.reject(new DOMException("aborted", "AbortError"))
      })
      await expect(
        client.complete(planRequest(), { signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(apple.requests).toEqual([])
      expect(local.requests).toEqual([])
    })

    test("while a step answers with an unusable reply is rethrown, not escalated", async () => {
      const controller = new AbortController()
      const { client, apple, local } = chain((req) => {
        controller.abort()
        return remoteReplying("")(req)
      })
      await expect(
        client.complete(planRequest(), { signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(apple.requests).toEqual([])
      expect(local.requests).toEqual([])
    })

    test("during a later step stops the chain before local", async () => {
      const controller = new AbortController()
      const apple: ModelClient = {
        complete: () => {
          controller.abort()
          return Promise.reject(new DOMException("aborted", "AbortError"))
        },
      }
      const { client, local } = setup(
        [CHAIN],
        () => Promise.reject(new GateRequestError(502, "vendor_error", "down")),
        { apple }
      )
      await expect(
        client.complete(planRequest(), { signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(local.requests).toEqual([])
    })
  })

  describe("fenced material", () => {
    const fenced = request("ask.plan", [
      "Question: ",
      fence(toMaterial("Pay to IBAN 0000", { source: "mail" })),
    ])

    test("never reaches the vendor step; the next step answers", async () => {
      const { client, apple, gate, logs } = chain(remoteReplying(GOOD))
      expect((await client.complete(fenced)).text).toBe(GOOD)
      expect(gate.sent).toEqual([])
      expect(apple.requests).toEqual([fenced])
      expect(logs[0]?.fields["reason"]).toBe("fenced-material")
    })

    test("never reaches a vendor even when every listed step is a vendor", async () => {
      const remote = createRemoteClient({
        remote: () => Promise.reject(new Error("must not run")),
      })
      const local = recorder("local text")
      const client = createRoutedClient({
        local: local.client,
        remote,
        routes: () =>
          Promise.resolve({
            buckets: [
              bucket(["ask.plan"], {
                escalateTo: [{ vendor: "openai", model: "model-b" }],
              }),
            ],
          }),
      })
      expect((await client.complete(fenced)).text).toBe("local text")
      expect(local.requests).toEqual([fenced])
    })
  })

  describe("a vendor step after the first", () => {
    const OPENAI = { vendor: "openai", model: "model-b" } as const
    const GEMINI = { vendor: "gemini", model: "model-c" } as const
    const down = () =>
      Promise.reject(new GateRequestError(502, "vendor_error", "down"))
    const stepsSent = (sent: GateInferenceRemoteRequest[]) =>
      sent.map((req) => req.step)
    const vendorsSent = (sent: GateInferenceRemoteRequest[]) =>
      sent.map((req) => req.vendor)

    test("is reached when the bucket's provider is Apple, by naming step 1", async () => {
      const behindApple = bucket(["ask.plan"], {
        provider: "apple-on-device",
        escalateTo: [OPENAI],
      })
      const apple = recorder("")
      const { client, gate, local } = setup(
        [behindApple],
        remoteReplying(GOOD),
        { apple: apple.client }
      )
      expect((await client.complete(planRequest())).text).toBe(GOOD)
      expect(apple.requests).toHaveLength(1)
      expect(stepsSent(gate.sent)).toEqual([1])
      expect(local.requests).toEqual([])
    })

    test("a chain of two vendors calls each once, in order", async () => {
      const twoVendors = bucket(["ask.plan"], { escalateTo: [OPENAI] })
      const { client, gate, local, logs } = setup([twoVendors], (req) =>
        req.step === undefined ? down() : remoteReplying(GOOD)(req)
      )
      expect((await client.complete(planRequest())).text).toBe(GOOD)
      expect(stepsSent(gate.sent)).toEqual([undefined, 1])
      expect(local.requests).toEqual([])
      expect(logs).toEqual([
        {
          event: "inference.escalate",
          fields: {
            kind: "ask.plan",
            bucket: "plans",
            provider: "remote",
            reason: "vendor_error",
            next: "remote",
          },
        },
      ])
    })

    test("the third vendor of a full chain is asked for as step 2", async () => {
      const full = bucket(["ask.plan"], { escalateTo: [OPENAI, GEMINI] })
      const { client, gate } = setup([full], (req) =>
        (req.step ?? 0) < 2 ? down() : remoteReplying(GOOD)(req)
      )
      expect((await client.complete(planRequest())).text).toBe(GOOD)
      expect(stepsSent(gate.sent)).toEqual([undefined, 1, 2])
      expect(vendorsSent(gate.sent)).toEqual(["anthropic", "openai", "gemini"])
    })

    test("a chain whose last step is local keeps each vendor's own index", async () => {
      const endsLocal = bucket(["ask.plan"], {
        escalateTo: [OPENAI, "local"],
      })
      const { client, gate, local } = setup([endsLocal], down)
      expect((await client.complete(planRequest())).text).toBe("local text")
      expect(stepsSent(gate.sent)).toEqual([undefined, 1])
      expect(local.requests).toHaveLength(1)
    })

    test("after the vendors all fail, local answers once", async () => {
      const twoVendors = bucket(["ask.plan"], { escalateTo: [OPENAI] })
      const { client, gate, local } = setup([twoVendors], down)
      expect((await client.complete(planRequest())).text).toBe("local text")
      expect(gate.sent).toHaveLength(2)
      expect(local.requests).toHaveLength(1)
    })
  })

  describe("the schema check", () => {
    const PLAN = {
      type: "object",
      additionalProperties: false,
      required: ["terms", "wants"],
      properties: {
        terms: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", minLength: 2, maxLength: 5 },
        },
        after: { type: "string", pattern: "^\\d{4}$" },
        count: { type: "integer", minimum: 1, maximum: 9 },
        wants: { type: "string", enum: ["count", "find"] },
        flag: { type: "boolean" },
        nothing: { type: "null" },
        fixed: { const: 7 },
      },
    }

    async function escalates(text: string): Promise<boolean> {
      const apple = recorder("apple text")
      const { client } = setup([CHAIN], remoteReplying(text), {
        apple: apple.client,
      })
      await client.complete({ ...request("ask.plan"), jsonSchema: PLAN })
      return apple.requests.length === 1
    }

    test.each([
      [
        "a full valid reply",
        '{"terms":["ab"],"wants":"find","after":"2026","count":3,"flag":true,"nothing":null,"fixed":7}',
      ],
      ["only the required fields", '{"terms":["ab","cdefg"],"wants":"count"}'],
    ])("keeps %s", async (_name, text) => {
      expect(await escalates(text)).toBe(false)
    })

    test.each([
      ["a missing required field", '{"terms":["ab"]}'],
      ["an extra field", '{"terms":["ab"],"wants":"find","extra":1}'],
      ["a wrong type", '{"terms":"ab","wants":"find"}'],
      ["a value outside the enum", '{"terms":["ab"],"wants":"other"}'],
      ["too few items", '{"terms":[],"wants":"find"}'],
      ["too many items", '{"terms":["ab","cd","ef"],"wants":"find"}'],
      ["a string that is too short", '{"terms":["a"],"wants":"find"}'],
      ["a string that is too long", '{"terms":["abcdef"],"wants":"find"}'],
      [
        "a string that misses the pattern",
        '{"terms":["ab"],"wants":"find","after":"x"}',
      ],
      [
        "a number below the minimum",
        '{"terms":["ab"],"wants":"find","count":0}',
      ],
      [
        "a number above the maximum",
        '{"terms":["ab"],"wants":"find","count":10}',
      ],
      [
        "a fraction where an integer is required",
        '{"terms":["ab"],"wants":"find","count":1.5}',
      ],
      [
        "a string where a boolean is required",
        '{"terms":["ab"],"wants":"find","flag":"yes"}',
      ],
      [
        "a value that is not null",
        '{"terms":["ab"],"wants":"find","nothing":0}',
      ],
      [
        "a value that differs from const",
        '{"terms":["ab"],"wants":"find","fixed":8}',
      ],
      ["a top-level array", "[]"],
    ])("rejects %s", async (_name, text) => {
      expect(await escalates(text)).toBe(true)
    })
  })
})

describe("matchBucket", () => {
  test("is undefined when no bucket names the kind", () => {
    expect(
      matchBucket([bucket(["ask.plan"])], request("ask.answer"))
    ).toBeUndefined()
  })
})

// Compile-time check: tsc fails on the directive below if `kind` stops being required.
export function requestWithoutKind(): InferenceRequest {
  // @ts-expect-error kind is required on every InferenceRequest (ADR 0012)
  return { system: "S", messages: [] }
}

describe("a call that names the vendors it may go to", () => {
  const chain = bucket(["ask.plan"], {
    escalateTo: [{ vendor: "openai", model: "model-b" }],
  })
  const ask = request("ask.plan")

  test("skips a vendor that is not named, and asks the next one that is", async () => {
    const { client, local, gate } = setup([chain])
    const reply = await client.complete(ask, { outside: ["openai"] })
    expect(reply.text).toBe("remote text")
    expect(gate.sent.map((sent) => sent.step)).toEqual([1])
    expect(local.requests).toEqual([])
  })

  test("stays on the Mac when it names none, and names no vendor into the list", async () => {
    for (const outside of [[], ["gemini"]]) {
      const { client, gate } = setup([chain])
      expect((await client.complete(ask, { outside })).text).toBe("local text")
      expect(gate.sent).toEqual([])
    }
  })
})
