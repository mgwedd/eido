import type {
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
} from "@eido/schemas"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { createRemoteClient } from "../inference/remote"
import { createRoutedClient } from "../inference/router"
import type { InferenceRequest, ModelClient } from "../inference/types"
import { createGateSettingsToolkit } from "../mcp"
import { askSettings } from "./settings"

// ADR 0012 and ADR 0015: settings mode runs on the local model only. Its prompt is always a list
// of prompt parts, which the remote provider refuses before anything is serialised, so even an
// owner-signed bucket that names `ask.settings` cannot send a settings turn off the Mac.

let docsRoot: string

beforeAll(async () => {
  docsRoot = await mkdtemp(path.join(os.tmpdir(), "eido-settings-remote-"))
})

afterAll(async () => {
  await rm(docsRoot, { recursive: true, force: true })
})

describe("settings mode and remote inference", () => {
  test("a vendor bucket for ask.settings still runs every step locally", async () => {
    const remoteCalls: GateInferenceRemoteRequest[] = []
    const local: InferenceRequest[] = []
    const replies = [
      { action: "call", tool: "tools", arguments: {} },
      { action: "answer", text: "answered on the Mac" },
    ]
    const localClient: ModelClient = {
      complete(req) {
        local.push(req)
        return Promise.resolve({
          text: JSON.stringify(replies.shift()),
          estimatedPromptTokens: 1,
          reportedPromptTokens: 1,
          truncationSuspected: false,
          finishReason: "stop",
        })
      },
    }
    const routes: GateInferenceRoutes = {
      buckets: [
        {
          name: "settings",
          kinds: ["ask.settings"],
          provider: { vendor: "anthropic", model: "model-a" },
        },
      ],
    }
    const client = createRoutedClient({
      local: localClient,
      remote: createRemoteClient({
        remote: (req) => {
          remoteCalls.push(req)
          return Promise.resolve({
            text: '{"action":"answer","text":"answered remotely"}',
            bucket: "settings",
            vendor: "anthropic",
            model: "model-a",
            inputTokens: 1,
            outputTokens: 1,
          })
        },
      }),
      routes: () => Promise.resolve(routes),
      log: () => undefined,
    })

    const result = await askSettings(
      "Which settings tools are enabled?",
      {
        role: "owner",
        toolkit: (posture) =>
          createGateSettingsToolkit({
            docsRoot,
            posture,
            inference: { routes: () => Promise.resolve({ buckets: [] }) },
            files: { roots: () => Promise.resolve({ roots: [] }) },
            gate: {
              view: () => Promise.reject(new Error("not read")),
              tools: () => Promise.resolve({ tools: [] }),
              stack: () => Promise.reject(new Error("not read")),
              inferenceCapabilities: () =>
                Promise.reject(new Error("not read")),
              models: () => Promise.reject(new Error("not read")),
              webSessionKey: () => Promise.reject(new Error("not read")),
              webSessionLive: () => Promise.reject(new Error("not read")),
              recordToolCall: () => Promise.resolve({ seq: 1 }),
            },
          }),
      },
      client
    )

    expect(remoteCalls).toEqual([])
    expect(result.answer).toBe("answered on the Mac")
    expect(local.map((req) => req.kind)).toEqual([
      "ask.settings",
      "ask.settings",
    ])
  })
})
