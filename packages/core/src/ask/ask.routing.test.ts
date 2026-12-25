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
import type { AskRoutingDeps } from "./types"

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
async function routedAsk(
  buckets: InferenceBucket[],
  localReplies: string[],
  routing?: AskRoutingDeps
) {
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
    timezone: "Etc/UTC",
    db,
    queue,
    budgetTokens: 3000,
    now: () => new Date("2030-06-01T00:00:00Z"),
    ...(routing === undefined ? {} : { routing }),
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

describe("prior turns in a routed Ask", () => {
  const HISTORY: AskRoutingDeps = {
    history: () => ({
      turns: [
        {
          id: "t1",
          role: "user",
          text: "PRIORQUESTION about the zebrafish lease",
          at: "2030-05-31T09:00:00Z",
          sources: [],
        },
        {
          id: "t2",
          role: "assistant",
          text: "PRIORANSWER roof repair is due",
          at: "2030-05-31T09:00:05Z",
          sources: [],
          route: "search",
        },
      ],
      digest: "PRIORDIGEST of earlier talk",
    }),
    planAssigned: () => Promise.resolve(true),
  }
  const ROUTE_WITH_PLAN = JSON.stringify({
    route: "search",
    terms: ["invoice"],
    wants: "find",
  })

  test("the local route call sees them, and the gate-bound plan call sees none of them", async () => {
    ingestMatching(db, 2, "invoice")
    const { result, sent, localRequests } = await routedAsk(
      [bucketFor(["ask.plan"])],
      [ROUTE_WITH_PLAN, "Paid [M1]."],
      HISTORY
    )
    expect(result.answer).toBe("Paid [M1].")
    // The signed assignment sent the plan step to the gate...
    expect(sent.map((r) => r.kind)).toEqual(["ask.plan"])
    // ...with only the question: no prior turn, no digest.
    const remote = JSON.stringify(sent)
    expect(remote).toContain("Was the invoice paid?")
    expect(remote).not.toContain("PRIORQUESTION")
    expect(remote).not.toContain("PRIORANSWER")
    expect(remote).not.toContain("PRIORDIGEST")
    // The route call stayed local and read the earlier turns.
    const route = JSON.stringify(localRequests[0]?.turns)
    expect(route).toContain("PRIORQUESTION about the zebrafish lease")
    expect(route).toContain("PRIORANSWER roof repair is due")
    expect(route).toContain("PRIORDIGEST of earlier talk")
  })

  test("with no bucket the plan call is local and still holds no prior turn", async () => {
    ingestMatching(db, 2, "invoice")
    const { sent, localRequests } = await routedAsk(
      [],
      [
        ROUTE_WITH_PLAN,
        JSON.stringify({ terms: ["invoice"], wants: "find" }),
        "Paid [M1].",
      ],
      HISTORY
    )
    expect(sent).toEqual([])
    expect(localRequests).toHaveLength(3)
    const plan = JSON.stringify(localRequests[1]?.turns)
    expect(plan).toContain("Was the invoice paid?")
    expect(plan).not.toContain("PRIOR")
  })
})
