import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { openIndex } from "../index/schema"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceRequest } from "../inference/types"
import { createGateSettingsToolkit } from "../mcp"
import { ask } from "./ask"
import { ingestMatching } from "./ask.test-support"
import type { AskOutside, OutsideAnswer } from "./types"

// ADR 0012 and ADR 0015: settings mode runs on the models on the Mac only. An AI outside eido that
// the rules would let answer everything, before the Mac, is never offered a settings turn.

let docsRoot: string

beforeAll(async () => {
  docsRoot = await mkdtemp(path.join(os.tmpdir(), "eido-settings-remote-"))
})

afterAll(async () => {
  await rm(docsRoot, { recursive: true, force: true })
})

/** An owner's question with that reader to ask, answered on the Mac by `replies` in order. */
async function askWith(question: string, replies: unknown[]) {
  const db = openIndex(":memory:")
  ingestMatching(db, 1, "invoice")
  const offered: string[] = []
  const outside: AskOutside = {
    open: ({ question: asked, sources }) => {
      offered.push(asked)
      const answer: OutsideAnswer = {
        party: "anthropic",
        model: "model-a",
        text: "answered outside [M1]",
        cutShort: false,
        tags: sources.map(({ tag }) => tag),
        read: { inFull: sources.length, partially: 0 },
        putBack: (text) => text,
      }
      return Promise.resolve({
        before: () => Promise.resolve({ answer, alone: false }),
        after: () => Promise.resolve(answer),
        sent: [{ party: "anthropic", items: sources.length }],
      })
    },
  }
  const local: InferenceRequest[] = []
  const result = await ask(question, {
    db,
    queue: createInferenceQueue({
      complete(req) {
        local.push(req)
        const next = replies.shift()
        return Promise.resolve({
          text: typeof next === "string" ? next : JSON.stringify(next),
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected: false,
          finishReason: "stop",
        })
      },
    }),
    budgetTokens: 4000,
    timezone: "Etc/UTC",
    outside,
    settings: {
      role: "owner",
      toolkit: (posture) =>
        createGateSettingsToolkit({
          docsRoot,
          posture,
          files: { roots: () => Promise.resolve({ roots: [] }) },
          gate: {
            view: () => Promise.reject(new Error("not read")),
            tools: () => Promise.resolve({ tools: [] }),
            stack: () => Promise.reject(new Error("not read")),
            inferenceCapabilities: () => Promise.reject(new Error("not read")),
            models: () => Promise.reject(new Error("not read")),
            webSessionKey: () => Promise.reject(new Error("not read")),
            webSessionLive: () => Promise.reject(new Error("not read")),
            recordToolCall: () => Promise.resolve({ seq: 1 }),
          },
        }),
    },
  })
  return { result, offered, kinds: local.map(({ kind }) => kind) }
}

describe("settings mode and an AI outside eido", () => {
  test("every step of a settings turn runs on the Mac", async () => {
    const { result, offered, kinds } = await askWith(
      "Which settings tools are enabled?",
      [
        { action: "call", tool: "tools", arguments: {} },
        { action: "answer", text: "answered on the Mac" },
      ]
    )
    expect(offered).toEqual([])
    expect(result.answer).toBe("answered on the Mac")
    expect(result.readBy).toBeUndefined()
    expect(kinds).toEqual(["ask.settings", "ask.settings"])
  })

  test("a settings turn that the Mac cannot answer is refused, not sent on", async () => {
    const { result, offered, kinds } = await askWith(
      "Which settings tools are enabled?",
      ["not a step"]
    )
    expect(offered).toEqual([])
    expect(result.status).toBe("refused")
    expect(result.readBy).toBeUndefined()
    expect(kinds).toEqual(["ask.settings"])
  })

  test("a secret typed into the question reaches no model at all", async () => {
    const { result, offered, kinds } = await askWith(
      "Set my OpenAI API key to sk-test-0000",
      []
    )
    expect(offered).toEqual([])
    expect(result.answer).toContain("Secrets never pass through the assistant.")
    expect(kinds).toEqual([])
  })

  test("the same reader does answer a question about mail", async () => {
    const { result, offered } = await askWith("When was the invoice paid?", [
      { terms: ["invoice"], wants: "find" },
    ])
    expect(offered).toEqual(["When was the invoice paid?"])
    expect(result.answer).toBe("answered outside [M1]")
    expect(result.readBy).toMatchObject({ party: "anthropic" })
  })
})
