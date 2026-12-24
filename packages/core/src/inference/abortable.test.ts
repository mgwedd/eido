import { describe, expect, test } from "vitest"
import type { InferenceBucket } from "@eido/schemas"
import { abortable, untilAborted } from "./abortable"
import { createInferenceQueue } from "./queue"
import { createRoutedClient } from "./router"
import type { CompleteOptions, InferenceResult, ModelClient } from "./types"

const REQUEST = {
  kind: "ask.answer" as const,
  system: "S",
  messages: [{ role: "user" as const, content: "Q" }],
}

const reply = (text: string): InferenceResult => ({
  text,
  estimatedPromptTokens: 1,
  reportedPromptTokens: 1,
  truncationSuspected: false,
  finishReason: "stop",
})

/** A provider that never answers and never looks at its signal. */
const deaf: ModelClient = { complete: () => new Promise(() => undefined) }

describe("abortable", () => {
  test("a queued job is dropped before it runs", async () => {
    const queue = createInferenceQueue(deaf)
    let release: () => void = () => undefined
    const first = queue.run(
      "foreground",
      () => new Promise<void>((resolve) => (release = resolve))
    )
    const stop = new AbortController()
    let ran = false
    const second = abortable(queue, stop.signal).run("foreground", () => {
      ran = true
      return Promise.resolve()
    })
    stop.abort()
    await expect(second).rejects.toMatchObject({ name: "AbortError" })
    release()
    await first
    expect(ran).toBe(false)
  })

  test("a provider that ignores its signal frees the queue all the same", async () => {
    const queue = createInferenceQueue(deaf)
    const stop = new AbortController()
    const running = abortable(queue, stop.signal).run("foreground", (client) =>
      client.complete(REQUEST)
    )
    const next = queue.run("foreground", () => Promise.resolve("next"))
    stop.abort()
    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    expect(await next).toBe("next")
  })

  test("a job stopped between two calls does not make the second", async () => {
    let calls = 0
    const queue = createInferenceQueue({
      complete: () => {
        calls += 1
        return Promise.resolve(reply("one"))
      },
    })
    const stop = new AbortController()
    await expect(
      abortable(queue, stop.signal).run("foreground", async (client) => {
        await client.complete(REQUEST)
        stop.abort()
        return client.complete(REQUEST)
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(calls).toBe(1)
  })

  test("the caller's own signal still counts, for a job and for one call", async () => {
    const signals: (AbortSignal | undefined)[] = []
    const queue = createInferenceQueue({
      complete: (_req, options?: CompleteOptions) => {
        signals.push(options?.signal)
        return Promise.resolve(reply("ok"))
      },
    })
    const stop = new AbortController()
    const own = new AbortController()
    const view = abortable(queue, stop.signal)
    await view.run("foreground", (client) =>
      client.complete(REQUEST, { signal: own.signal })
    )
    own.abort()
    expect(signals[0]?.aborted).toBe(true)
    await expect(
      view.run("foreground", () => Promise.resolve(), { signal: own.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  test("batches stop with the signal, and pending is the queue's own", async () => {
    const queue = createInferenceQueue(deaf, { foregroundHoldMs: 0 })
    const stop = new AbortController()
    const view = abortable(queue, stop.signal)
    const batches = view.runBatched(
      [1, 2],
      { tokensOf: () => 1, maxBatchTokens: 1 },
      (_batch, client) => client.complete(REQUEST)
    )
    expect(view.pending).toEqual({ foreground: 0, assistant: 0, background: 1 })
    stop.abort()
    await expect(batches).rejects.toMatchObject({ name: "AbortError" })
    expect(view.pending.background).toBe(0)
  })

  test("a stop at the vendor step tries no other provider and logs no fallback", async () => {
    const bucket: InferenceBucket = {
      name: "plans",
      kinds: ["ask.plan"],
      provider: { vendor: "anthropic", model: "model-a" },
    }
    const local: string[] = []
    const log: string[] = []
    let asked: () => void = () => undefined
    const vendorAsked = new Promise<void>((resolve) => (asked = resolve))
    const remote: ModelClient = {
      complete: (_req, options) =>
        new Promise((_resolve, reject) => {
          asked()
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("request destroyed"))
          })
        }),
    }
    const queue = createInferenceQueue(
      createRoutedClient({
        local: {
          complete: (req) => {
            local.push(req.kind)
            return Promise.resolve(reply("local"))
          },
        },
        remote: { ...remote, atStep: () => remote },
        routes: () => Promise.resolve({ buckets: [bucket] }),
        log: (event) => log.push(event),
      })
    )
    const stop = new AbortController()
    const running = abortable(queue, stop.signal).run("foreground", (client) =>
      client.complete({ ...REQUEST, kind: "ask.plan" })
    )
    await vendorAsked
    stop.abort()
    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(local).toEqual([])
    expect(log).toEqual([])
  })
})

describe("untilAborted", () => {
  test("passes a result and a failure through", async () => {
    const { signal } = new AbortController()
    expect(await untilAborted(Promise.resolve(1), signal)).toBe(1)
    await expect(
      untilAborted(Promise.reject(new Error("no")), signal)
    ).rejects.toThrow("no")
    expect(await untilAborted(Promise.resolve(2), undefined)).toBe(2)
  })

  test("rejects at once when the signal has aborted already", async () => {
    await expect(
      untilAborted(new Promise(() => undefined), AbortSignal.abort())
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})
