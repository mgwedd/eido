import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantAskAnswer } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { ingestMatching } from "../ask/ask.test-support"
import { plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceRequest, ModelClient } from "../inference/types"
import { openIndex } from "../index/schema"
import { ANSWER_MAX, assistantAsk } from "./ask"

let db: DatabaseSync

beforeEach(() => {
  db = openIndex(":memory:")
  ingestMatching(db, 2, "invoice")
})

function queueAnswering(replies: string[]) {
  const requests: InferenceRequest[] = []
  const client: ModelClient = {
    complete: (req) => {
      requests.push(req)
      return Promise.resolve({
        text: replies.shift() ?? "",
        estimatedPromptTokens: 0,
        reportedPromptTokens: 0,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
  return { requests, queue: createInferenceQueue(client) }
}

const plan = (term: string) => JSON.stringify({ terms: [term], wants: "find" })

describe("assistantAsk", () => {
  test("returns only the answer text, in the gate's answer shape", async () => {
    const { queue } = queueAnswering([plan("invoice"), "It was paid [M1]."])
    const reply = await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    expect(reply).toEqual({ status: "answered", answer: "It was paid [M1]." })
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })

  test("fences the question in the prompt", async () => {
    const { requests, queue } = queueAnswering([plan("invoice"), "Paid."])
    await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    const content = requests[0]?.messages[0]?.content
    if (content === undefined || typeof content === "string")
      throw new Error("expected prompt parts")
    expect(plainContent(content, "B")).toContain(
      '<material id="B" source="remote_question">\nWas the invoice paid?\n</material id="B">'
    )
  })

  test("answers no match with empty text when nothing in the index matches", async () => {
    const { requests, queue } = queueAnswering([plan("zeppelin")])
    expect(
      await assistantAsk("Any zeppelin bookings?", {
        db,
        queue,
        budgetTokens: 3000,
      })
    ).toEqual({ status: "no_match", answer: "" })
    expect(requests.map((request) => request.kind)).toEqual(["ask.plan"])
  })

  test("cuts an over-long answer to the schema limit, for the gate to refuse by size", async () => {
    const { queue } = queueAnswering([
      plan("invoice"),
      "x".repeat(ANSWER_MAX + 50),
    ])
    const reply = await assistantAsk("Was the invoice paid?", {
      db,
      queue,
      budgetTokens: 3000,
    })
    expect(reply.answer).toHaveLength(16_000)
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
  })
})
