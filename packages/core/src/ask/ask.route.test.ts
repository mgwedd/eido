import type { DatabaseSync } from "node:sqlite"
import type { GateInferenceRemoteRequest } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { createModelClient } from "../inference/client"
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/fence"
import { PromptTooLargeError } from "../inference/errors"
import { createInferenceQueue } from "../inference/queue"
import { createRemoteClient } from "../inference/remote"
import { createRoutedClient } from "../inference/router"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer } from "../inference/stub-server"
import type {
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import { openIndex } from "../index/schema"
import { ask } from "./ask"
import { FULL_PROMPT, answerReply, ingestMatching } from "./ask.test-support"
import { runChat } from "./chat"
import type { AskChatHandler, AskDeps, AskResult } from "./types"

// Turn routing in `ask` (#1291): the dispatch after the code checks, the search route's plan, the
// chat handler, the override and every fallback.

let db: DatabaseSync
let server: StubModelServer | undefined

beforeEach(() => {
  db = openIndex(":memory:")
})

afterEach(async () => {
  await server?.close()
  server = undefined
})

type Scripted = string | Error

/** A model client that answers each request from `script` in order and records every request. */
function fakeClient(script: Scripted[]): {
  client: ModelClient
  requests: InferenceRequest[]
} {
  const requests: InferenceRequest[] = []
  const queue = [...script]
  return {
    requests,
    client: {
      complete: (req) => {
        requests.push(req)
        const next = queue.shift()
        if (next === undefined)
          return Promise.reject(new Error("no reply scripted"))
        if (next instanceof Error) return Promise.reject(next)
        return Promise.resolve({
          text: next,
          estimatedPromptTokens: 10,
          reportedPromptTokens: FULL_PROMPT,
          truncationSuspected: false,
          finishReason: "stop",
        } satisfies InferenceResult)
      },
    },
  }
}

function deps(client: ModelClient, extra: Partial<AskDeps> = {}): AskDeps {
  return {
    timezone: "Etc/UTC",
    db,
    queue: createInferenceQueue(client),
    budgetTokens: 3000,
    now: () => new Date("2030-06-01T00:00:00Z"),
    routing: {},
    ...extra,
  }
}

const PLAN = JSON.stringify({ terms: ["invoice"], wants: "find" })
const SEARCH_ROUTE = JSON.stringify({
  route: "search",
  terms: ["invoice"],
  wants: "find",
})
const GREETING = JSON.stringify({ route: "chat", topic: "greeting" })

const CHAT_REPLY: AskResult = {
  status: "answered",
  answer: "Hello.",
  citations: [],
  coverage: {
    searched: 0,
    matched: 0,
    readInFull: 0,
    readPartially: 0,
    notRead: 0,
    label: "none",
  },
  facts: { matchCount: null },
  figures: [],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
}

describe("a routed Ask turn", () => {
  test("a search route's plan replaces the plan step: two model calls, as before routing", async () => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([SEARCH_ROUTE, "Paid [M1]."])
    const result = await ask("Was the invoice paid?", deps(client))
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.answer"])
    expect(result.route).toBe("search")
    expect(result.answer).toBe("Paid [M1].")
    expect(result.coverage.matched).toBe(2)
  })

  test("the route request carries the date, the message and the route grammar", async () => {
    const { client, requests } = fakeClient([
      JSON.stringify({ route: "search", terms: ["zebra"], wants: "find" }),
    ])
    await ask("any zebra?", deps(client))
    expect(requests[0]?.messages).toEqual([
      {
        role: "user",
        content: "Today is Saturday, 2030-06-01.\nMessage: any zebra?",
      },
    ])
    expect(requests[0]?.temperature).toBe(0)
    expect(requests[0]?.jsonSchema).toHaveProperty("oneOf")
  })

  test("a follow-up reaches the router with the prior turns and the digest ahead of the message", async () => {
    const { client, requests } = fakeClient([
      JSON.stringify({ route: "search", terms: ["invoice"], wants: "find" }),
    ])
    await ask(
      "what about last week?",
      deps(client, {
        routing: {
          history: () => ({
            turns: [
              {
                id: "t1",
                role: "user",
                text: "any invoices from Acme?",
                at: "2030-05-31T09:00:00Z",
                sources: [],
              },
              {
                id: "t2",
                role: "assistant",
                text: "Two invoices from Acme.",
                at: "2030-05-31T09:00:05Z",
                sources: [],
                route: "search",
              },
            ],
            digest: "The owner is reviewing Acme invoices.",
          }),
        },
      })
    )
    const content = requests[0]?.messages[0]?.content
    expect(typeof content).not.toBe("string")
    expect(
      plainContent(Array.isArray(content) ? content : [], ESTIMATE_BOUNDARY)
    ).toBe(
      [
        "Earlier in this conversation (summary):",
        '<material id="00000000000000000000000000000000" source="summary">',
        "The owner is reviewing Acme invoices.",
        '</material id="00000000000000000000000000000000">',
        "",
        "Conversation so far:",
        "[user Fri, May 31, 2030, 9:00 AM] any invoices from Acme?",
        "[assistant Fri, May 31, 2030, 9:00 AM route=search]",
        '<material id="00000000000000000000000000000000" source="assistant">',
        "Two invoices from Acme.",
        '</material id="00000000000000000000000000000000">',
        "",
        "Today is Saturday, 2030-06-01.",
        "Message: what about last week?",
      ].join("\n")
    )
  })

  test("the plan step that follows an unparsed route still sees the question alone", async () => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient(["not json", PLAN, "Paid [M1]."])
    await ask(
      "Was the invoice paid?",
      deps(client, {
        routing: {
          history: () => ({
            turns: [
              {
                id: "t1",
                role: "user",
                text: "PRIORTEXT zebrafish",
                at: "2030-05-31T09:00:00Z",
                sources: [],
              },
            ],
            digest: "PRIORDIGEST",
          }),
        },
      })
    )
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
    expect(JSON.stringify(requests[0]?.messages)).toContain("PRIORTEXT")
    expect(JSON.stringify(requests[1])).not.toContain("PRIOR")
  })

  test("a chat route goes to the chat handler, in the same job, and comes back as chat", async () => {
    const { client, requests } = fakeClient([GREETING])
    const chat = vi.fn<AskChatHandler>(() => Promise.resolve(CHAT_REPLY))
    const result = await ask(
      "hi, how are you?",
      deps(client, { routing: { chat } })
    )
    expect(chat).toHaveBeenCalledWith("hi, how are you?", "greeting", client)
    expect(requests.map((r) => r.kind)).toEqual(["ask.route"])
    expect(result).toEqual({ ...CHAT_REPLY, route: "chat" })
  })

  test.each([
    ["Good morning!", "greeting"],
    ["Thanks, Eido.", "thanks"],
    ["What can you do?", "capabilities"],
  ])(
    "%s makes one model call, the reply, and no routing call",
    async (message, topic) => {
      const { client, requests } = fakeClient(["Hello."])
      const chat = vi.fn<AskChatHandler>((question, _topic, c) =>
        runChat(
          question,
          {
            timezone: "Etc/UTC",
            leanings: { email: 0, calendar: 0, files: 0, things: 0 },
            budgetTokens: 3000,
          },
          c
        )
      )
      const result = await ask(message, deps(client, { routing: { chat } }))
      expect(requests.map((r) => r.kind)).toEqual(["ask.chat"])
      expect(chat.mock.calls[0]?.[1]).toBe(topic)
      expect(result).toMatchObject({ answer: "Hello.", route: "chat" })
    }
  )

  test("a question about a secret is answered while a background job holds the model", async () => {
    const { client, requests } = fakeClient([])
    const queue = createInferenceQueue(client)
    void queue.run("background", () => new Promise(() => undefined))
    const result = await ask(
      "Set my OpenAI API key",
      deps(client, {
        queue,
        settings: {
          role: "owner",
          toolkit: () => {
            throw new Error("no toolkit is needed")
          },
        },
      })
    )
    expect(result.answer).toContain("Secrets never pass through the assistant.")
    expect(requests).toEqual([])
  })

  test("a chat route that names a person goes to search with its own plan step, not to chat", async () => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([GREETING, PLAN, "Yes [M1]."])
    const chat = vi.fn<AskChatHandler>(() => Promise.resolve(CHAT_REPLY))
    const result = await ask(
      "hi, did Priya send the invoice?",
      deps(client, { routing: { chat } })
    )
    expect(chat).not.toHaveBeenCalled()
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
    expect(result.route).toBe("search")
    expect(result.answer).toBe("Yes [M1].")
  })

  test("a chat route with no chat handler is answered by search", async () => {
    const { client, requests } = fakeClient([
      GREETING,
      JSON.stringify({ terms: ["hello"], wants: "find" }),
    ])
    const result = await ask("hello", deps(client))
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.plan"])
    expect(result.route).toBe("search")
    expect(result.status).toBe("no_match")
  })

  test.each([
    ["a reply that does not parse", "not json"],
    ["a read route", JSON.stringify({ route: "read", area: "email" })],
    ["a propose route", JSON.stringify({ route: "propose" })],
  ])("%s falls back to today's search", async (_name, reply) => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([reply, PLAN, "Paid [M1]."])
    const result = await ask("Was the invoice paid?", deps(client))
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
    expect(result.route).toBe("search")
    expect(result.answer).toBe("Paid [M1].")
  })

  test("a route request too large for the model falls back to search, which refuses as before", async () => {
    const { client, requests } = fakeClient([
      new PromptTooLargeError(5000, 6000, 4096),
      new PromptTooLargeError(5000, 6000, 4096),
    ])
    const result = await ask("Was the invoice paid?", deps(client))
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.plan"])
    expect(result.status).toBe("refused")
    expect(result.reason).toBe("the question does not fit the model's context")
    expect(result.route).toBe("search")
  })

  test("a route request over the ask budget is not sent; the search refuses as before", async () => {
    const { client, requests } = fakeClient([])
    const result = await ask(
      "Was the invoice paid?",
      deps(client, { budgetTokens: 10 })
    )
    expect(requests).toEqual([])
    expect(result.status).toBe("refused")
    expect(result.reason).toBe("the question does not fit the model's context")
  })

  test("a model that is unavailable fails the turn as the plan step does", async () => {
    const { client } = fakeClient([new Error("fetch failed")])
    await expect(ask("hi", deps(client))).rejects.toThrow("fetch failed")
  })

  test("without routing the turn is today's search: a plan, then an answer, and no route", async () => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([PLAN, "Paid [M1]."])
    const result = await ask(
      "Was the invoice paid?",
      deps(client, { routing: undefined })
    )
    expect(requests.map((r) => r.kind)).toEqual(["ask.plan", "ask.answer"])
    expect(result.route).toBeUndefined()
  })

  test("the code checks run before the router: a notes lookup makes no route call", async () => {
    const { client, requests } = fakeClient([])
    const result = await ask(
      "What did I note about swimming pools?",
      deps(client)
    )
    expect(requests).toEqual([])
    expect(result.coverage.label).toBe(
      "No local notes source is configured or indexed."
    )
    expect(result.route).toBeUndefined()
  })
})

describe("a routed Ask through the routed client", () => {
  test("the route call stays local even when a bucket sends ask.plan to the gate", async () => {
    ingestMatching(db, 2, "invoice")
    server = await startStubModelServer({
      replies: [SEARCH_ROUTE, "Paid [M1]."].map((text) =>
        answerReply(text, FULL_PROMPT)
      ),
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
        return Promise.reject(new Error("the gate was called"))
      },
    })
    const queue = createInferenceQueue(
      createRoutedClient({
        local,
        remote,
        routes: () =>
          Promise.resolve({
            buckets: [
              {
                name: "plans",
                kinds: ["ask.plan"],
                provider: { vendor: "anthropic", model: "model-a" },
              },
            ],
          }),
      })
    )
    const result = await ask("Was the invoice paid?", {
      timezone: "Etc/UTC",
      db,
      queue,
      budgetTokens: 3000,
      now: () => new Date("2030-06-01T00:00:00Z"),
      routing: {},
    })
    expect(result.answer).toBe("Paid [M1].")
    expect(sent).toEqual([])
    expect(server.completions()).toHaveLength(2)
  })
})
