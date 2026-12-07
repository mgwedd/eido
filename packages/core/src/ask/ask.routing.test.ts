import type { DatabaseSync } from "node:sqlite"
import type {
  GateInferenceRemoteRequest,
  InferenceBucket,
  InferenceTaskKind,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { createModelClient } from "../inference/client"
import { createRemoteClient } from "../inference/remote"
import { createRoutedClient } from "../inference/router"
import { createInferenceQueue } from "../inference/queue"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer } from "../inference/stub-server"
import { openIndex } from "../index/schema"
import { ask } from "./ask"
import { answerReply, ingestMatching, FULL_PROMPT } from "./ask.test-support"

let db: DatabaseSync
let server: StubModelServer | undefined

beforeEach(() => {
  db = openIndex(":memory:")
})

afterEach(async () => {
  await server?.close()
  server = undefined
})

function bucketFor(kinds: InferenceTaskKind[]): InferenceBucket {
  return {
    name: "plans",
    kinds,
    provider: { vendor: "anthropic", model: "model-a" },
  }
}

/** An Ask whose model queue is the routed client: a stub local server and a fake gate. */
async function routedAsk(buckets: InferenceBucket[], localReplies: string[]) {
  server = await startStubModelServer({
    replies: localReplies.map((text) => answerReply(text, FULL_PROMPT)),
  })
  const local = createModelClient({
    baseUrl: server.url,
    contextTokens: 100_000,
    maxReplyTokens: 256,
    tripwireMinPromptTokens: 10,
  })
  const sent: GateInferenceRemoteRequest[] = []
  const remote = createRemoteClient({
    remote: (request) => {
      sent.push(request)
      return Promise.resolve({
        text: JSON.stringify({ terms: ["invoice"], wants: "find" }),
        bucket: "plans",
        vendor: "anthropic",
        model: "model-a",
        inputTokens: FULL_PROMPT,
        outputTokens: 5,
      })
    },
  })
  const queue = createInferenceQueue(
    createRoutedClient({
      local,
      remote,
      routes: () => Promise.resolve({ buckets }),
    })
  )
  const result = await ask("Was the invoice paid?", {
    db,
    queue,
    budgetTokens: 3000,
    now: () => new Date("2030-06-01T00:00:00Z"),
  })
  return { result, sent, localRequests: server.completions() }
}

describe("an Ask through the routed client", () => {
  test("with no bucket both steps run on the local model", async () => {
    ingestMatching(db, 2, "invoice")
    const { result, sent, localRequests } = await routedAsk(
      [],
      [JSON.stringify({ terms: ["invoice"], wants: "find" }), "Paid [M1]."]
    )
    expect(result.answer).toBe("Paid [M1].")
    expect(sent).toEqual([])
    expect(localRequests).toHaveLength(2)
  })

  test("a bucket for ask.plan sends the plan step to the gate and the answer step stays local", async () => {
    ingestMatching(db, 2, "invoice")
    const { result, sent, localRequests } = await routedAsk(
      [bucketFor(["ask.plan"])],
      ["Paid [M1]."]
    )
    expect(result.status).toBe("answered")
    expect(result.answer).toBe("Paid [M1].")
    expect(sent.map((r) => r.kind)).toEqual(["ask.plan"])
    expect(localRequests).toHaveLength(1)
  })

  test("a forged bucket for ask.answer cannot send the answer step, which holds fenced mail", async () => {
    ingestMatching(db, 2, "invoice")
    const { result, sent, localRequests } = await routedAsk(
      [bucketFor(["ask.plan", "ask.answer"])],
      ["Paid [M1]."]
    )
    expect(result.answer).toBe("Paid [M1].")
    expect(sent.map((r) => r.kind)).toEqual(["ask.plan"])
    expect(localRequests).toHaveLength(1)
  })
})
