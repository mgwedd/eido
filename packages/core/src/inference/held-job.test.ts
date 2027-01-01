import { describe, expect, test } from "vitest"
import { abortable } from "./abortable"
import { withJob } from "./held-job"
import { createInferenceQueue } from "./queue"
import type { InferenceRequest, ModelClient } from "./types"

const request = (content: string): InferenceRequest => ({
  kind: "ask.answer",
  system: "S",
  messages: [{ role: "user", content }],
})

/** A model that notes what it was asked, in order. */
function recorder(): { client: ModelClient; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    client: {
      complete: ({ messages }) => {
        const content = messages[0]?.content
        asked.push(typeof content === "string" ? content : "")
        return Promise.resolve({
          text: "",
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected: false,
          finishReason: "stop",
        })
      },
    },
  }
}

describe("a held job", () => {
  test("keeps the queue between two calls, and lets others through once it is given back", async () => {
    const { client, asked } = recorder()
    const queue = createInferenceQueue(client)
    let other: Promise<unknown> = Promise.resolve()
    await withJob(queue, "foreground", async (job) => {
      await job.client.complete(request("one"))
      other = queue.run("foreground", (own) => own.complete(request("other")))
      await job.client.complete(request("two"))
      job.end()
      await other
      await job.client.complete(request("three"))
    })
    expect(asked).toEqual(["one", "two", "other", "three"])
  })

  test("is given back when the work fails", async () => {
    const queue = createInferenceQueue(recorder().client)
    await expect(
      withJob(queue, "foreground", async (job) => {
        await job.take()
        throw new Error("broken")
      })
    ).rejects.toThrow("broken")
    await expect(
      queue.run("foreground", () => Promise.resolve("next"))
    ).resolves.toBe("next")
  })

  test("is dropped while it waits when the question is stopped", async () => {
    const { client, asked } = recorder()
    const queue = createInferenceQueue(client)
    let release: () => void = () => undefined
    const first = queue.run(
      "foreground",
      () => new Promise<void>((resolve) => (release = resolve))
    )
    const stop = new AbortController()
    const work = withJob(abortable(queue, stop.signal), "foreground", (job) =>
      job.client.complete(request("late"))
    )
    stop.abort()
    await expect(work).rejects.toMatchObject({ name: "AbortError" })
    release()
    await first
    expect(queue.pending.foreground).toBe(0)
    expect(asked).toEqual([])
  })
})
