import { GateRequestError, GateUnavailableError } from "@eido/gate"
import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
  InferenceBucket,
  InferenceTaskKind,
} from "@eido/schemas"
import { afterEach, describe, expect, test, vi } from "vitest"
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
      remote: { complete: () => Promise.reject(new Error("must not run")) },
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
      remote: { complete: () => Promise.reject(new Error("must not run")) },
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
