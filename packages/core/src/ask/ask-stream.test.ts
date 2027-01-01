import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { createInferenceQueue } from "../inference/queue"
import type { CompleteOptions, ModelClient } from "../inference/types"
import { openIndex } from "../index/schema"
import { ask } from "./ask"
import type { Scripted } from "./ask.test-support"
import {
  FULL_PROMPT,
  ingestMatching,
  planReply,
  scripted,
} from "./ask.test-support"

let db: DatabaseSync
let model: Scripted | undefined

beforeEach(() => {
  db = openIndex(":memory:")
})

afterEach(async () => {
  await model?.server.close()
  model = undefined
})

const PLAN = { terms: ["invoice"], wants: "find" }

async function streamed(
  deltas: string[],
  heard: string[]
): Promise<Awaited<ReturnType<typeof ask>>> {
  ingestMatching(db, 2, "invoice")
  model = await scripted([
    planReply(PLAN),
    { deltas, promptTokens: FULL_PROMPT },
  ])
  return ask("When was the invoice paid?", {
    timezone: "Etc/UTC",
    db,
    queue: model.queue,
    budgetTokens: 3000,
    onText: (delta) => heard.push(delta),
  })
}

describe("streamed answer text", () => {
  test("shows counts and no tags while writing, and the final answer carries the checked citations", async () => {
    const heard: string[] = []
    const result = await streamed(
      ["Paid ", "[M1] and ", "[M9]; {matches} found."],
      heard
    )
    expect(heard.join("")).toBe("Paid and; 2 found.")
    expect(result.answer).toBe("Paid [M1] and; 2 found.")
    expect(result.droppedTags).toEqual(["M9"])
    expect(result.citations.map((citation) => citation.tag)).toEqual(["M1"])
  })

  test("text the checks replace is shown while writing and absent from the final answer", async () => {
    const heard: string[] = []
    const result = await streamed(["It never ", "happened."], heard)
    expect(heard.join("")).toBe("It never happened.")
    expect(result.answer).toBe("No match found in the 2 messages read in full.")
  })

  test("a model stream that fails partway rejects after the text it had sent", async () => {
    ingestMatching(db, 2, "invoice")
    model = await scripted([
      planReply(PLAN),
      {
        rawBody: 'data: {"content":"Paid on ","stop":false}\n\n',
        promptTokens: FULL_PROMPT,
      },
    ])
    const heard: string[] = []
    await expect(
      ask("When was the invoice paid?", {
        timezone: "Etc/UTC",
        db,
        queue: model.queue,
        budgetTokens: 3000,
        onText: (delta) => heard.push(delta),
      })
    ).rejects.toThrow("stream ended before the final chunk")
    expect(heard.join("")).toBe("Paid on")
  }, 30_000)

  test("without onText the answer step is asked for no streaming", async () => {
    const seen: (CompleteOptions | undefined)[] = []
    const client: ModelClient = {
      complete(req, opts) {
        seen.push(opts)
        return Promise.resolve({
          text: req.kind === "ask.plan" ? JSON.stringify(PLAN) : "Paid.",
          estimatedPromptTokens: 1,
          reportedPromptTokens: FULL_PROMPT,
          truncationSuspected: false,
          finishReason: "stop",
        })
      },
    }
    ingestMatching(db, 2, "invoice")
    await ask("When was the invoice paid?", {
      timezone: "Etc/UTC",
      db,
      queue: createInferenceQueue(client),
      budgetTokens: 3000,
    })
    expect(seen).toEqual([undefined, undefined])
  })

  test("only the answer step is streamed, never the plan", async () => {
    const seen: { kind: string; streams: boolean }[] = []
    const client: ModelClient = {
      complete(req, opts) {
        seen.push({ kind: req.kind, streams: opts?.onText !== undefined })
        return Promise.resolve({
          text: req.kind === "ask.plan" ? JSON.stringify(PLAN) : "Paid.",
          estimatedPromptTokens: 1,
          reportedPromptTokens: FULL_PROMPT,
          truncationSuspected: false,
          finishReason: "stop",
        })
      },
    }
    ingestMatching(db, 2, "invoice")
    await ask("When was the invoice paid?", {
      timezone: "Etc/UTC",
      db,
      queue: createInferenceQueue(client),
      budgetTokens: 3000,
      onText: () => undefined,
    })
    expect(seen).toEqual([
      { kind: "ask.plan", streams: false },
      { kind: "ask.answer", streams: true },
    ])
  })
})
