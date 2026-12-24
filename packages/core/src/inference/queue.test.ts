import { afterEach, describe, expect, it, vi } from "vitest"

import { createModelClient } from "./client"
import { InferenceError } from "./errors"
import { plainContent } from "./fence"
import {
  FOREGROUND_HOLD_MS,
  MAX_STOPS,
  STOP_GRACE_MS,
  createInferenceQueue,
  localOnly,
  splitIntoBatches,
} from "./queue"
import type { BatchPlan } from "./queue"
import { startStubModelServer } from "./stub-server"
import type { InferenceRequest, InferenceResult, ModelClient } from "./types"

interface Call {
  label: string
  items: string[]
  resolve: () => void
  reject: (error: Error) => void
}

// A client whose calls resolve on demand, so ordering is deterministic with no timers.
function controllableClient() {
  const calls: Call[] = []
  const started: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const client: ModelClient = {
    complete(req: InferenceRequest): Promise<InferenceResult> {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const label = plainContent(req.messages[0]?.content ?? "")
      started.push(label)
      return new Promise<InferenceResult>((resolve, reject) => {
        calls.push({
          label,
          items: req.messages.map((m) => plainContent(m.content)),
          resolve: () => {
            inFlight -= 1
            resolve({
              text: label,
              estimatedPromptTokens: 0,
              reportedPromptTokens: 0,
              truncationSuspected: false,
              finishReason: "stop",
            })
          },
          reject: (error) => {
            inFlight -= 1
            reject(error)
          },
        })
      })
    },
  }
  return {
    client,
    started,
    calls,
    maxInFlight: () => maxInFlight,
    // Finish the oldest unfinished call, then let promise continuations run.
    async finish(): Promise<void> {
      calls.shift()?.resolve()
      await settle()
    },
  }
}

// The order tests run with no pause after a foreground job; its own tests are further down.
const NO_HOLD = { foregroundHoldMs: 0 }

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function ask(client: ModelClient, label: string): Promise<string> {
  return client
    .complete({
      kind: "ask.answer",
      system: "s",
      messages: [{ role: "user", content: label }],
    })
    .then((r) => r.text)
}

describe("scheduling", () => {
  it("runs a foreground job right after the running job, ahead of queued background jobs", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const done = [
      q.run("background", (c) => ask(c, "bg1")),
      q.run("background", (c) => ask(c, "bg2")),
      q.run("background", (c) => ask(c, "bg3")),
      q.run("background", (c) => ask(c, "bg4")),
    ]
    await settle()
    expect(stub.started).toEqual(["bg1"])
    done.push(q.run("foreground", (c) => ask(c, "fg")))
    await stub.finish()
    expect(stub.started).toEqual(["bg1", "fg"])
    await stub.finish()
    await stub.finish()
    await stub.finish()
    await stub.finish()
    expect(stub.started).toEqual(["bg1", "fg", "bg2", "bg3", "bg4"])
    await expect(Promise.all(done)).resolves.toEqual([
      "bg1",
      "bg2",
      "bg3",
      "bg4",
      "fg",
    ])
  })

  it("keeps submission order within each lane", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const all = [
      q.run("background", (c) => ask(c, "blocker")),
      q.run("background", (c) => ask(c, "bgA")),
      q.run("foreground", (c) => ask(c, "fgA")),
      q.run("background", (c) => ask(c, "bgB")),
      q.run("foreground", (c) => ask(c, "fgB")),
    ]
    await settle()
    for (let i = 0; i < 5; i++) await stub.finish()
    await Promise.all(all)
    expect(stub.started).toEqual(["blocker", "fgA", "fgB", "bgA", "bgB"])
  })

  it("never has more than one complete call in flight over a mixed workload", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const all: Promise<string>[] = []
    for (let i = 0; i < 6; i++) {
      all.push(
        q.run(i % 2 === 0 ? "background" : "foreground", (c) =>
          ask(c, `job${String(i)}`)
        )
      )
    }
    await settle()
    for (let i = 0; i < 6; i++) await stub.finish()
    await Promise.all(all)
    expect(stub.started).toHaveLength(6)
    expect(stub.maxInFlight()).toBe(1)
  })

  it("reports pending jobs per lane, not counting the running one", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    void q.run("background", (c) => ask(c, "running"))
    void q.run("background", (c) => ask(c, "b"))
    void q.run("foreground", (c) => ask(c, "f1"))
    void q.run("foreground", (c) => ask(c, "f2"))
    void q.run("assistant", (c) => ask(c, "a1"))
    await settle()
    expect(q.pending).toEqual({ foreground: 2, assistant: 1, background: 1 })
  })

  it("runs a remote assistant's job after the owner's foreground work and before background work", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const jobs = [
      q.run("background", (c) => ask(c, "running")),
      q.run("background", (c) => ask(c, "b")),
      q.run("assistant", (c) => ask(c, "a")),
      q.run("foreground", (c) => ask(c, "f")),
    ]
    await settle()
    for (let i = 0; i < jobs.length; i += 1) await stub.finish()
    await Promise.all(jobs)
    expect(stub.started).toEqual(["running", "f", "a", "b"])
  })
})

describe("errors and abort", () => {
  it("rejects only the failing job and runs the next", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const boom = new Error("boom")
    const failing = q.run("foreground", async (c) => {
      await ask(c, "bad")
    })
    const after = q.run("foreground", (c) => ask(c, "good"))
    const failed = expect(failing).rejects.toBe(boom)
    await settle()
    stub.calls.shift()?.reject(boom)
    await failed
    await settle()
    await stub.finish()
    await expect(after).resolves.toBe("good")
  })

  it("rejects a job that throws synchronously and continues", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const failing = q.run("background", () => {
      throw new Error("sync")
    })
    const after = q.run("background", (c) => ask(c, "next"))
    await expect(failing).rejects.toThrow("sync")
    await settle()
    await stub.finish()
    await expect(after).resolves.toBe("next")
  })

  it("rejects a queued job with AbortError and it never reaches the model", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const controller = new AbortController()
    const first = q.run("background", (c) => ask(c, "first"))
    const doomed = q.run("background", (c) => ask(c, "doomed"), {
      signal: controller.signal,
    })
    const other = q.run("background", (c) => ask(c, "other"))
    await settle()
    controller.abort()
    await expect(doomed).rejects.toMatchObject({ name: "AbortError" })
    expect(q.pending.background).toBe(1)
    await stub.finish()
    await stub.finish()
    await Promise.all([first, other])
    expect(stub.started).toEqual(["first", "other"])
  })

  it("rejects at once when the signal is already aborted", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const controller = new AbortController()
    controller.abort()
    await expect(
      q.run("foreground", (c) => ask(c, "x"), { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(stub.started).toEqual([])
  })

  it("does not interrupt a running job when its signal aborts later", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const controller = new AbortController()
    const running = q.run("foreground", (c) => ask(c, "run"), {
      signal: controller.signal,
    })
    await settle()
    controller.abort()
    await stub.finish()
    await expect(running).resolves.toBe("run")
  })

  it("passes a client error such as PromptTooLargeError through unchanged", async () => {
    const { PromptTooLargeError } = await import("./errors")
    const tooLarge = new PromptTooLargeError(10, 20, 15)
    const q = createInferenceQueue({
      complete: () => Promise.reject(tooLarge),
    })
    await expect(
      q.run("foreground", (c) =>
        c.complete({ kind: "ask.answer", system: "s", messages: [] })
      )
    ).rejects.toBe(tooLarge)
  })
})

const wordPlan = (
  extra: Partial<BatchPlan<string>> = {}
): BatchPlan<string> => ({
  tokensOf: (s) => s.length,
  maxBatchTokens: 10,
  ...extra,
})

describe("splitIntoBatches", () => {
  it("packs in order and starts a new batch when the next item would overflow", () => {
    const { batches, oversize } = splitIntoBatches(
      ["aaaa", "bbbb", "cc", "dddddd", "e"],
      wordPlan()
    )
    expect(batches).toEqual([
      ["aaaa", "bbbb", "cc"],
      ["dddddd", "e"],
    ])
    expect(oversize).toEqual([])
  })

  it("allows a batch to reach exactly maxBatchTokens", () => {
    expect(splitIntoBatches(["aaaaa", "bbbbb"], wordPlan()).batches).toEqual([
      ["aaaaa", "bbbbb"],
    ])
  })

  it("splits oversize items out without disturbing the neighbours' order", () => {
    const { batches, oversize } = splitIntoBatches(
      ["aaa", "x".repeat(11), "bbb"],
      wordPlan()
    )
    expect(oversize).toEqual(["x".repeat(11)])
    expect(batches).toEqual([["aaa", "bbb"]])
  })

  it("honours maxBatchItems", () => {
    const { batches } = splitIntoBatches(
      ["a", "b", "c", "d", "e"],
      wordPlan({ maxBatchItems: 2 })
    )
    expect(batches).toEqual([["a", "b"], ["c", "d"], ["e"]])
  })

  it("returns nothing for no items", () => {
    expect(splitIntoBatches([], wordPlan())).toEqual({
      batches: [],
      oversize: [],
    })
  })

  it("rejects invalid plans and token counts", () => {
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ maxBatchTokens: 0 }))
    ).toThrow(RangeError)
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ maxBatchTokens: Infinity }))
    ).toThrow(RangeError)
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ maxBatchItems: 0 }))
    ).toThrow(RangeError)
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ maxBatchItems: 1.5 }))
    ).toThrow(RangeError)
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ tokensOf: () => -1 }))
    ).toThrow(RangeError)
    expect(() =>
      splitIntoBatches(["a"], wordPlan({ tokensOf: () => NaN }))
    ).toThrow(RangeError)
  })
})

describe("runBatched", () => {
  const batchJob = (c: ModelClient, batch: string[]) =>
    c
      .complete({
        kind: "ask.answer",
        system: "s",
        messages: batch.map((content) => ({ role: "user", content })),
      })
      .then(() => batch.length)

  it("splits 500 items into in-order batches under the cap and never sends them all at once", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const items = Array.from({ length: 500 }, (_, i) => `item-${String(i)}`)
    const plan: BatchPlan<string> = {
      tokensOf: (s) => s.length,
      maxBatchTokens: 100,
    }
    let finished = false
    const result = q
      .runBatched(items, plan, (batch, c) => batchJob(c, batch))
      .finally(() => {
        finished = true
      })
    while (!finished) {
      await settle()
      await stub.finish()
    }
    const { batches, oversize } = await result
    expect(oversize).toEqual([])
    for (const b of batches) {
      expect(b.items.reduce((n, s) => n + s.length, 0)).toBeLessThanOrEqual(100)
    }
    expect(batches.flatMap((b) => b.items)).toEqual(items)
    expect(batches.map((b) => b.output)).toEqual(
      batches.map((b) => b.items.length)
    )
    expect(batches.length).toBeGreaterThan(1)
    expect(stub.maxInFlight()).toBe(1)
  })

  it("serves a foreground job between two batches and processes every item exactly once", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const items = ["aaaaaa", "bbbbbb", "cccccc", "dddddd"]
    const batched = q.runBatched(
      items,
      wordPlan({ maxBatchTokens: 12 }),
      (batch, c) => batchJob(c, batch)
    )
    await settle()
    expect(stub.started).toEqual(["aaaaaa"])
    const fg = q.run("foreground", (c) => ask(c, "fg"))
    await stub.finish()
    expect(stub.started).toEqual(["aaaaaa", "fg"])
    await stub.finish()
    await stub.finish()
    await Promise.all([fg, batched])
    expect(stub.started).toEqual(["aaaaaa", "fg", "cccccc"])
    const result = await batched
    expect(result.batches.flatMap((b) => b.items)).toEqual(items)
  })

  it("returns oversize items and does not send them", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const big = "x".repeat(11)
    const result = q.runBatched(["aaa", big, "bbb"], wordPlan(), (batch, c) =>
      batchJob(c, batch)
    )
    await settle()
    await stub.finish()
    const { batches, oversize } = await result
    expect(oversize).toEqual([big])
    expect(batches.flatMap((b) => b.items)).toEqual(["aaa", "bbb"])
    expect(stub.calls.flatMap((c) => c.items)).not.toContain(big)
    expect(stub.started).toEqual(["aaa"])
  })

  it("rejects with the first failure and cancels its still-queued batches", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const boom = new Error("batch failed")
    const result = q.runBatched(
      ["aaaaaa", "bbbbbb", "cccccc"],
      wordPlan({ maxBatchTokens: 6 }),
      (batch, c) => batchJob(c, batch)
    )
    const rejected = expect(result).rejects.toBe(boom)
    await settle()
    stub.calls.shift()?.reject(boom)
    await rejected
    await settle()
    expect(stub.started).toEqual(["aaaaaa"])
    expect(q.pending.background).toBe(0)
  })

  it("rejects with AbortError and drops queued batches when the signal aborts", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const controller = new AbortController()
    const result = q.runBatched(
      ["aaaaaa", "bbbbbb", "cccccc"],
      wordPlan({ maxBatchTokens: 6 }),
      (batch, c) => batchJob(c, batch),
      { signal: controller.signal }
    )
    const rejected = expect(result).rejects.toMatchObject({
      name: "AbortError",
    })
    await settle()
    controller.abort()
    await rejected
    await stub.finish()
    expect(stub.started).toEqual(["aaaaaa"])
  })

  it("rejects at once when the signal is already aborted", async () => {
    const stub = controllableClient()
    const q = createInferenceQueue(stub.client, NO_HOLD)
    const controller = new AbortController()
    controller.abort()
    await expect(
      q.runBatched(["a"], wordPlan(), (batch, c) => batchJob(c, batch), {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(stub.started).toEqual([])
  })

  it("resolves empty for no items", async () => {
    const q = createInferenceQueue(controllableClient().client)
    await expect(
      q.runBatched([], wordPlan(), () => Promise.resolve(0))
    ).resolves.toEqual({ batches: [], oversize: [] })
  })
})

describe("localOnly", () => {
  const named = (name: string): ModelClient => ({
    complete: () =>
      Promise.resolve({
        text: name,
        estimatedPromptTokens: 0,
        reportedPromptTokens: 0,
        truncationSuspected: false,
        finishReason: "stop",
      }),
  })

  it("hands every job the local client, never the queue's own", async () => {
    const local = named("local")
    const view = localOnly(createInferenceQueue(named("routed")), local)
    const viaRun = await view.run("foreground", async (client) => {
      return (
        await client.complete({ kind: "ask.plan", system: "", messages: [] })
      ).text
    })
    expect(viaRun).toBe("local")
    const batched = await view.runBatched(
      ["a", "b"],
      { tokensOf: () => 1, maxBatchTokens: 1 },
      async (batch, client) =>
        `${(await client.complete({ kind: "ask.plan", system: "", messages: [] })).text}:${batch.join("")}`
    )
    expect(batched.batches.map((batch) => batch.output)).toEqual([
      "local:a",
      "local:b",
    ])
  })

  it("waits behind the shared queue's running job and counts in its lanes", async () => {
    const queue = createInferenceQueue(named("routed"))
    const view = localOnly(queue, named("local"))
    const order: string[] = []
    let release = (): void => undefined
    const first = queue.run(
      "background",
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            order.push("background")
            resolve()
          }
        })
    )
    const second = view.run("foreground", () => {
      order.push("local")
      return Promise.resolve()
    })
    await Promise.resolve()
    expect(view.pending).toEqual({ foreground: 1, assistant: 0, background: 0 })
    release()
    await Promise.all([first, second])
    expect(order).toEqual(["background", "local"])
  })
})

/** A model whose calls end when told to, or reject when their signal aborts, as llama-server's client does. */
function abortableClient() {
  const started: string[] = []
  const aborted: string[] = []
  const finishers: (() => void)[] = []
  const client: ModelClient = {
    complete: (req, opts) =>
      new Promise((resolve, reject) => {
        const label = plainContent(req.messages[0]?.content ?? "")
        started.push(label)
        const onAbort = (): void => {
          aborted.push(label)
          reject(new InferenceError("aborted", null, "the request was aborted"))
        }
        if (opts?.signal?.aborted === true) {
          onAbort()
          return
        }
        opts?.signal?.addEventListener("abort", onAbort, { once: true })
        finishers.push(() => {
          opts?.signal?.removeEventListener("abort", onAbort)
          resolve({
            text: label,
            estimatedPromptTokens: 0,
            reportedPromptTokens: 0,
            truncationSuspected: false,
            finishReason: "stop",
          })
        })
      }),
  }
  return {
    client,
    started,
    aborted,
    /** Ends the newest call. */
    async finish(): Promise<void> {
      finishers.at(-1)?.()
      await vi.advanceTimersByTimeAsync(0)
    },
  }
}

describe("stopping a background job for a foreground one", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup() {
    vi.useFakeTimers()
    const model = abortableClient()
    const logs: { event: string; fields: Record<string, string> }[] = []
    const q = createInferenceQueue(model.client, {
      log: (event, fields) => logs.push({ event, fields: { ...fields } }),
    })
    return { model, logs, q }
  }

  it("starts the foreground job while a long background job is running, and the background caller still gets its result", async () => {
    const { model, q } = setup()
    const background = q.run("background", (c) => ask(c, "bg"))
    const other = q.run("background", (c) => ask(c, "bg2"))
    const foreground = q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    expect(model.aborted).toEqual(["bg"])
    expect(model.started).toEqual(["bg", "fg"])
    await model.finish()
    await expect(foreground).resolves.toBe("fg")
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    // The stopped job starts over ahead of the ones queued after it.
    expect(model.started).toEqual(["bg", "fg", "bg"])
    await model.finish()
    await expect(background).resolves.toBe("bg")
    await model.finish()
    await expect(other).resolves.toBe("bg2")
  })

  it("does not stop a background job that ends within the grace period", async () => {
    const { model, q, logs } = setup()
    const background = q.run("background", (c) => ask(c, "bg"))
    const foreground = q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1)
    expect(model.started).toEqual(["bg"])
    await model.finish()
    await expect(background).resolves.toBe("bg")
    expect(model.started).toEqual(["bg", "fg"])
    // The timer of the job that ended does not reach the one that runs now.
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    await model.finish()
    await expect(foreground).resolves.toBe("fg")
    expect(model.aborted).toEqual([])
    expect(logs.map((l) => l.event)).toEqual(["inference.queue_wait"])
  })

  it("stops nothing for a question cancelled during the grace period", async () => {
    const { model, q } = setup()
    const background = q.run("background", (c) => ask(c, "bg"))
    const question = new AbortController()
    const foreground = q.run("foreground", (c) => ask(c, "fg"), {
      signal: question.signal,
    })
    const cancelled = expect(foreground).rejects.toMatchObject({
      name: "AbortError",
    })
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1)
    question.abort()
    await cancelled
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 3)
    expect(model.aborted).toEqual([])
    await model.finish()
    await expect(background).resolves.toBe("bg")
    expect(model.started).toEqual(["bg"])
  })

  it("gives the background job the full grace period of the next question when the first is cancelled", async () => {
    const { model, q } = setup()
    void q.run("background", (c) => ask(c, "bg"))
    const first = new AbortController()
    const cancelled = expect(
      q.run("foreground", (c) => ask(c, "fg1"), { signal: first.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 500)
    void q.run("foreground", (c) => ask(c, "fg2"))
    first.abort()
    await cancelled
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1)
    expect(model.aborted).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(model.started).toEqual(["bg", "fg2"])
  })

  it("lets a job that was stopped the most times allowed run to its end", async () => {
    const { model, q, logs } = setup()
    const background = q.run("background", (c) => ask(c, "bg"))
    for (let i = 0; i < MAX_STOPS; i += 1) {
      const foreground = q.run("foreground", (c) => ask(c, "fg"))
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
      await model.finish()
      await expect(foreground).resolves.toBe("fg")
      await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    }
    expect(model.started).toEqual(["bg", "fg", "bg", "fg", "bg"])
    const last = q.run("foreground", (c) => ask(c, "last"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 10)
    expect(model.aborted).toEqual(["bg", "bg"])
    await model.finish()
    await expect(background).resolves.toBe("bg")
    await model.finish()
    await expect(last).resolves.toBe("last")
    expect(
      logs
        .filter((l) => l.event === "inference.background_stopped")
        .map((l) => l.fields)
    ).toEqual([
      { waitMs: "2000", stops: "1" },
      { waitMs: "2000", stops: "2" },
    ])
  })

  it("never stops an assistant job", async () => {
    const { model, q } = setup()
    const assistant = q.run("assistant", (c) => ask(c, "remote"))
    void q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 5)
    expect(model.started).toEqual(["remote"])
    await model.finish()
    await expect(assistant).resolves.toBe("remote")
  })

  it("passes the caller's own cancel of a running job through, and does not run it again", async () => {
    const { model, q } = setup()
    const caller = new AbortController()
    const background = q.run(
      "background",
      (c) =>
        c.complete(
          {
            kind: "ask.answer",
            system: "s",
            messages: [{ role: "user", content: "bg" }],
          },
          { signal: caller.signal }
        ),
      { signal: caller.signal }
    )
    const cancelled = expect(background).rejects.toMatchObject({
      kind: "aborted",
    })
    const foreground = q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(10)
    caller.abort()
    await cancelled
    await model.finish()
    await expect(foreground).resolves.toBe("fg")
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 5)
    expect(model.started).toEqual(["bg", "fg"])
  })

  it("cancels a stopped job that waits to start over when its caller gives up", async () => {
    const { model, q } = setup()
    const caller = new AbortController()
    const background = q.run("background", (c) => ask(c, "bg"), {
      signal: caller.signal,
    })
    const cancelled = expect(background).rejects.toMatchObject({
      name: "AbortError",
    })
    void q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    expect(q.pending.background).toBe(1)
    caller.abort()
    await cancelled
    await model.finish()
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    expect(model.started).toEqual(["bg", "fg"])
  })

  it("cancels a job whose caller gives up while it is being stopped", async () => {
    vi.useFakeTimers()
    const caller = new AbortController()
    const started: string[] = []
    const q = createInferenceQueue({
      complete: (_req, opts) => {
        started.push("call")
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            // The connection takes a moment to close.
            setTimeout(() => {
              reject(new Error("closed"))
            }, 100)
          })
        })
      },
    })
    const background = q.run("background", (c) => ask(c, "bg"), {
      signal: caller.signal,
    })
    const cancelled = expect(background).rejects.toMatchObject({
      name: "AbortError",
    })
    const foreground = q.run("foreground", () => Promise.resolve("fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + 50)
    caller.abort()
    await vi.advanceTimersByTimeAsync(50)
    await cancelled
    await expect(foreground).resolves.toBe("fg")
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    expect(started).toEqual(["call"])
  })

  it("starts a job of several calls over from its first, and does not start the next call after a stop", async () => {
    const { model, q } = setup()
    let release = (): void => undefined
    let runs = 0
    const background = q.run("background", async (c) => {
      runs += 1
      const first = runs === 1
      if (first)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return ask(c, `run${String(runs)}`)
    })
    const foreground = q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(model.started).toEqual(["fg"])
    await model.finish()
    await expect(foreground).resolves.toBe("fg")
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    await model.finish()
    await expect(background).resolves.toBe("run2")
  })

  it("keeps the result of a job that finished in spite of the stop", async () => {
    vi.useFakeTimers()
    let calls = 0
    const q = createInferenceQueue({
      complete: () => {
        calls += 1
        return new Promise((resolve) =>
          setTimeout(() => {
            resolve({
              text: "done",
              estimatedPromptTokens: 0,
              reportedPromptTokens: 0,
              truncationSuspected: false,
              finishReason: "stop",
            })
          }, STOP_GRACE_MS + 100)
        )
      },
    })
    const background = q.run("background", (c) => ask(c, "bg"))
    void q.run("foreground", () => Promise.resolve())
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + 100)
    await expect(background).resolves.toBe("done")
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS * 5)
    expect(calls).toBe(1)
  })

  it("starts a stopped batch over without cancelling the batches behind it", async () => {
    const { model, q } = setup()
    const batched = q.runBatched(
      ["aaaaaa", "bbbbbb"],
      wordPlan({ maxBatchTokens: 6 }),
      (batch, c) => ask(c, batch.join())
    )
    void q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    await model.finish()
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    await model.finish()
    await model.finish()
    expect((await batched).batches.map((b) => b.output)).toEqual([
      "aaaaaa",
      "bbbbbb",
    ])
    expect(model.started).toEqual(["aaaaaa", "fg", "aaaaaa", "bbbbbb"])
  })

  it("stops a local-only job too, and hands it the local client again", async () => {
    vi.useFakeTimers()
    const routed = abortableClient()
    const local = abortableClient()
    const q = createInferenceQueue(routed.client)
    const background = localOnly(q, local.client).run("background", (c) =>
      ask(c, "private")
    )
    void q.run("foreground", (c) => ask(c, "fg"))
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    expect(local.aborted).toEqual(["private"])
    expect(routed.started).toEqual(["fg"])
    await routed.finish()
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS)
    await local.finish()
    await expect(background).resolves.toBe("private")
    expect(routed.started).toEqual(["fg"])
  })

  it("starts no background job between two steps of a question, and starts it once the hold is over", async () => {
    const { model, q } = setup()
    const first = q.run("foreground", (c) => ask(c, "step1"))
    const background = q.run("background", (c) => ask(c, "bg"))
    await vi.advanceTimersByTimeAsync(0)
    await model.finish()
    await first
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS - 1)
    expect(model.started).toEqual(["step1"])
    const second = q.run("foreground", (c) => ask(c, "step2"))
    await vi.advanceTimersByTimeAsync(0)
    expect(model.started).toEqual(["step1", "step2"])
    await model.finish()
    await second
    // The hold counts from the second step.
    await vi.advanceTimersByTimeAsync(FOREGROUND_HOLD_MS - 1)
    expect(model.started).toEqual(["step1", "step2"])
    await vi.advanceTimersByTimeAsync(1)
    expect(model.started).toEqual(["step1", "step2", "bg"])
    await model.finish()
    await expect(background).resolves.toBe("bg")
  })

  it("logs how long each foreground and assistant job waited, and no content", async () => {
    const { model, q, logs } = setup()
    void q.run("background", (c) => ask(c, "SECRET-bg"))
    void q.run("foreground", (c) => ask(c, "SECRET-fg"))
    void q.run("assistant", (c) => ask(c, "SECRET-remote"))
    await vi.advanceTimersByTimeAsync(700)
    await model.finish()
    await vi.advanceTimersByTimeAsync(300)
    await model.finish()
    expect(logs).toEqual([
      {
        event: "inference.queue_wait",
        fields: { lane: "foreground", waitMs: "700" },
      },
      {
        event: "inference.queue_wait",
        fields: { lane: "assistant", waitMs: "1000" },
      },
    ])
  })
})

describe("a stop against a model server", () => {
  it("closes the stopped job's connection, so the server's slot is free for the question", async () => {
    let writing = (): void => undefined
    const started = new Promise<void>((resolve) => {
      writing = resolve
    })
    const server = await startStubModelServer({
      replies: [
        { deltas: ["half"], hang: true, onFirstChunk: () => writing() },
        { deltas: ["answer"] },
        { deltas: ["whole"] },
      ],
    })
    try {
      const q = createInferenceQueue(
        createModelClient({
          baseUrl: server.url,
          contextTokens: 8192,
          maxReplyTokens: 256,
        }),
        { stopGraceMs: 50, foregroundHoldMs: 0 }
      )
      const background = q.run("background", (c) => ask(c, "bg"))
      await started
      const foreground = q.run("foreground", (c) => ask(c, "fg"))
      await expect(foreground).resolves.toBe("answer")
      await expect(background).resolves.toBe("whole")
    } finally {
      await server.close()
    }
  }, 30_000)
})
