import { describe, expect, it } from "vitest"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceRequest } from "../inference/types"
import { PROPOSE_SYSTEM_PROMPT } from "../propose/prompt"
import { ANSWER_SYSTEM } from "./ask"
import { CHAT_SYSTEM } from "./chat"
import { ROUTE_SYSTEM } from "./route"
import { SETTINGS_SYSTEM } from "./settings"
import { warmAsk } from "./warm"

describe("warmAsk", () => {
  it("has the model read the fixed beginning of each call, and nothing of the owner's", async () => {
    const sent: InferenceRequest[] = []
    const lanes: string[] = []
    const queue = createInferenceQueue({
      complete: (request) => {
        sent.push(request)
        return Promise.resolve({
          text: ".",
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected: false,
          finishReason: "length",
        })
      },
    })
    await warmAsk({
      ...queue,
      run: (lane, job, options) => {
        lanes.push(lane)
        return queue.run(lane, job, options)
      },
    })
    expect(sent.map((request) => request.system)).toEqual([
      ROUTE_SYSTEM,
      ANSWER_SYSTEM,
      CHAT_SYSTEM,
      SETTINGS_SYSTEM,
      PROPOSE_SYSTEM_PROMPT,
    ])
    for (const request of sent)
      expect(request).toMatchObject({
        messages: [{ role: "user", content: "." }],
        maxTokens: 1,
      })
    expect(new Set(lanes)).toEqual(new Set(["background"]))
  })
})
