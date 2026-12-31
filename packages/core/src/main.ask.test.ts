import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ROLE_COOKIE } from "./api/caller-role"
import type { CoreApi } from "./api/index"
import { markLookedThrough } from "./extraction/extraction.test-support"
import { ingestBatch } from "./index/ingest"
import type { InferenceQueue } from "./inference/queue"
import { purgeSourceRef } from "./index/purge"
import { startStubModelServer } from "./inference/stub-server"
import { fakeGate } from "./propose/propose.test-support"
import type { StubModelServer, StubReply } from "./inference/stub-server"
import type { InferenceRequest } from "./inference/types"
import {
  CONVERSATION_DIGEST_SWEEP_INTERVAL_MS,
  dataPlaneConfig,
  runDataPlane,
} from "./main"
import { ownerFetch, serveSignedIn } from "./api/session.test-support"
import type { DataPlane } from "./main"

// The chat over the whole data plane: what a question waits for, what a stop leaves behind, and
// how often a long conversation is summarized.

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const SEARCH = JSON.stringify({
  route: "search",
  terms: ["invoice"],
  wants: "find",
})
const CHAT = JSON.stringify({ route: "chat", topic: "general" })

let dir: string
let model: StubModelServer
let plane: DataPlane
let api: CoreApi
/** What the plane's gate is asked to store, and what happens as it is asked. */
let proposals: ReturnType<typeof fakeGate>["proposals"]
let onProposal: () => Promise<void>
/** Every request the queue sends on, and what happens before it is answered. */
let requests: InferenceRequest[]
let onRequest: (request: InferenceRequest) => Promise<unknown>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-ask-"))
  onProposal = () => Promise.resolve()
  requests = []
  onRequest = () => Promise.resolve()
})

/** `queue` that lets the test see each request and act before its answer. */
const watched = (queue: InferenceQueue): InferenceQueue => ({
  run: (lane, job, options) =>
    queue.run(
      lane,
      (client) =>
        job({
          complete: async (request, more) => {
            requests.push(request)
            await onRequest(request)
            return client.complete(request, more)
          },
        }),
      options
    ),
  runBatched: (...args) => queue.runBatched(...args),
  get pending() {
    return queue.pending
  },
})

afterEach(async () => {
  vi.useRealTimers()
  await api.close()
  await plane.close()
  await model.close()
  rmSync(dir, { recursive: true, force: true })
})

async function serve(
  replies: (string | StubReply)[],
  freshen: () => Promise<void> = () => Promise.resolve(),
  more: Record<string, string> = {}
): Promise<void> {
  model = await startStubModelServer({
    contextTokens: 8192,
    replies: replies.map((r) => (typeof r === "string" ? { deltas: [r] } : r)),
  })
  const env = {
    EIDO_DATA_DIR: join(dir, "data"),
    EIDO_GATE_SOCKET: join(dir, "missing.sock"),
    EIDO_CORE_PORT: "0",
    EIDO_LLAMA_HOST: "127.0.0.1",
    EIDO_LLAMA_PORT: new URL(model.url).port,
    ...more,
  }
  const config = dataPlaneConfig(env)
  const running = runDataPlane(config, env)
  const gate = fakeGate()
  proposals = gate.proposals
  plane = {
    ...running,
    freshen,
    getInferenceQueue: async () => watched(await running.getInferenceQueue()),
    gate: {
      ...running.gate,
      propose: async (proposal) => {
        await onProposal()
        return gate.propose(proposal)
      },
    },
  }
  plane.db
    .prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
    )
    .run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
  ingestBatch(plane.db, {
    connector: "gmail",
    stream: "INBOX",
    documents: [
      {
        sha256: "a".repeat(64),
        source: "gmail",
        sourceRef: "gm-1",
        mime: "message/rfc822",
        entityId: "entity-test",
        title: "Invoice",
        body: "The invoice was paid on 2030-01-04.",
        occurredAt: "2030-01-04T00:00:00.000Z",
      },
    ],
    nextCursor: "{}",
  })
  markLookedThrough(plane.db, "a".repeat(64))
  api = await serveSignedIn(plane, config.api)
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  // A cookie of the caller's own, such as a role's, decides who is asking.
  const send = headers["cookie"] === undefined ? ownerFetch : fetch
  return send(`http://127.0.0.1:${String(api.port)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

const STREAM = { accept: "text/event-stream" }
const turns = () =>
  plane.conversation?.getTurns("ask").map((t) => [t.role, t.text])

describe("a question over the data plane", () => {
  it("streams what was found, then the words, then the checked answer", async () => {
    await serve([SEARCH, "Paid [M1]."])
    const response = await post(
      "/ask",
      { question: "When was the invoice paid?" },
      STREAM
    )
    const text = await response.text()
    expect([...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1])).toEqual([
      "found",
      "delta",
      "final",
    ])
    expect(text).toContain(
      `event: found\ndata: ${JSON.stringify({
        items: [
          {
            documentId: "a".repeat(64),
            source: "gmail",
            title: "Invoice",
            occurredAt: "2030-01-04T00:00:00.000Z",
          },
        ],
      })}`
    )
  }, 30_000)

  it("stopped while the model writes keeps the question, stores no answer and frees the model", async () => {
    let writing: () => void = () => undefined
    const started = new Promise<void>((resolve) => (writing = resolve))
    await serve([
      SEARCH,
      { deltas: ["The inv"], hang: true, onFirstChunk: () => writing() },
      SEARCH,
      "Paid [M1].",
    ])
    const log = vi.spyOn(plane, "log")
    const response = await post(
      "/ask",
      { question: "When was the invoice paid?", askId: ID },
      STREAM
    )
    await started
    expect((await post("/ask/stop", { askId: ID })).status).toBe(204)
    const text = await response.text()
    expect(text).not.toContain("event: error")
    expect(text).not.toContain("event: final")
    expect(turns()).toEqual([["user", "When was the invoice paid?"]])

    // The model server's one slot is free: the next question runs to its end.
    const next = await post("/ask", { question: "Was the invoice paid?" })
    expect(await next.json()).toMatchObject({ answer: "Paid [M1]." })
    expect(turns()?.map(([role]) => role)).toEqual([
      "user",
      "user",
      "assistant",
    ])
    const events = log.mock.calls.map(([event]) => event)
    expect(events).not.toContain("inference.fallback_local")
    expect(events).not.toContain("request.failed")
  }, 30_000)

  it.each<[string, string | null]>([
    ["removed", null],
    ["edited", "The invoice is not paid yet."],
  ])(
    "keeps no answer from a text that was %s while it was written, and says that it could not answer",
    async (_change, body) => {
      await serve([SEARCH, "Paid [M1]."])
      const write = (words: string) => {
        const sha256 = createHash("sha256").update(words).digest("hex")
        const sourceRef = "text-1"
        ingestBatch(plane.db, {
          connector: "messages",
          stream: "messages",
          documents: [
            {
              sha256,
              source: "messages",
              sourceRef,
              mime: "application/x-eido-message",
              entityId: "entity-test",
              body: words,
              occurredAt: "2030-01-05T00:00:00.000Z",
            },
          ],
          heads: [{ source: "messages", sourceRef, sha256 }],
          nextCursor: "{}",
        })
      }
      write("I paid the invoice, the invoice is done.")
      const store = plane.conversation
      if (store === undefined) throw new Error("no conversation store")
      const append = store.appendTurn.bind(store)
      vi.spyOn(store, "appendTurn").mockImplementation((...turn) => {
        // A sync that was first in the queue of writes.
        if (turn[1].role === "assistant")
          if (body === null) purgeSourceRef(plane.db, "messages", "text-1")
          else write(body)
        return append(...turn)
      })
      const question = "Is the invoice paid?"
      const response = await post("/ask", { question }, STREAM)
      const text = await response.text()
      expect(text).toContain("event: error")
      expect(text).not.toContain("event: final")
      expect(turns()).toEqual([["user", question]])
    },
    30_000
  )

  it("stopped once a change reached the gate, stores the answer that says so and sends it", async () => {
    const todo = (title: string) => ({
      kind: "things.add_todo",
      args: { title },
    })
    await serve([
      JSON.stringify({ route: "propose" }),
      JSON.stringify({
        result: "intents",
        intents: [todo("Buy milk"), todo("Buy bread")],
      }),
    ])
    onProposal = async () => {
      expect((await post("/ask/stop", { askId: ID })).status).toBe(204)
    }
    const question = "Add a to-do to buy milk and one to buy bread"
    const response = await post("/ask", { question, askId: ID }, STREAM)
    const text = await response.text()
    const answer = "Proposed 1 change for your approval: things.add_todo."
    expect(text).toContain("event: final")
    expect(text).toContain(answer)
    expect(proposals).toHaveLength(1)
    expect(turns()).toEqual([
      ["user", question],
      ["assistant", answer],
    ])
  }, 30_000)

  it("stopped before a change reaches the gate, proposes and stores nothing", async () => {
    let writing: () => void = () => undefined
    const started = new Promise<void>((resolve) => (writing = resolve))
    await serve([
      JSON.stringify({ route: "propose" }),
      { deltas: ['{"result"'], hang: true, onFirstChunk: () => writing() },
    ])
    const question = "Add a to-do to buy milk"
    const response = await post("/ask", { question, askId: ID }, STREAM)
    await started
    await post("/ask/stop", { askId: ID })
    expect(await response.text()).not.toContain("event: final")
    expect(proposals).toEqual([])
    expect(turns()).toEqual([["user", question]])
  }, 30_000)

  it("answers small talk and chat while Things is still being read", async () => {
    let freshened = 0
    await serve(["Hello.", CHAT, "Because of scattering."], () => {
      freshened += 1
      return new Promise(() => undefined)
    })
    expect(
      await (await post("/ask", { question: "Thanks!" })).json()
    ).toMatchObject({ answer: "Hello.", route: "chat" })
    expect(
      await (await post("/ask", { question: "Why is the sky blue?" })).json()
    ).toMatchObject({ answer: "Because of scattering.", route: "chat" })
    // The read is started all the same, so the next question finds it done.
    expect(freshened).toBe(2)
  }, 30_000)

  it("routes a search while Things is read, and searches only after it", async () => {
    let release: () => void = () => undefined
    const reading = new Promise<void>((resolve) => (release = resolve))
    await serve([SEARCH, "Paid [M1]."], () => reading)
    const answer = post("/ask", { question: "When was the invoice paid?" })
    await vi.waitFor(() => expect(model.completions()).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(model.completions()).toHaveLength(1)
    release()
    expect(await (await answer).json()).toMatchObject({ answer: "Paid [M1]." })
  }, 30_000)

  it("a voice turn waits the same way and is answered as before", async () => {
    let release: () => void = () => undefined
    const reading = new Promise<void>((resolve) => (release = resolve))
    const plan = JSON.stringify({ terms: ["invoice"], wants: "find" })
    await serve([plan, "Paid [M1]."], () => reading)
    const spoken = post("/voice/turn", { transcript: "Was the invoice paid?" })
    await vi.waitFor(() => expect(model.completions()).toHaveLength(1))
    release()
    expect(await (await spoken).json()).toEqual({
      status: "answered",
      spoken: "Paid.",
    })
  }, 30_000)

  it("a failed read of Things fails only the questions that need it", async () => {
    await serve([CHAT, "Because."], () => Promise.reject(new Error("down")))
    expect(
      (await post("/ask", { question: "Why is the sky blue?" })).status
    ).toBe(200)
  }, 30_000)

  it("a long conversation is summarized once, not at every question", async () => {
    const summary = JSON.stringify({ summary: "They spoke of boats." })
    await serve([summary, CHAT, "First.", CHAT, "Second."])
    const at = (n: number) => new Date(Date.UTC(2030, 0, 1, 0, n)).toISOString()
    for (let n = 0; n < 18; n++)
      await plane.conversation?.appendTurn("ask", {
        id: `old-${String(n)}`,
        role: n % 2 === 0 ? "user" : "assistant",
        text: `${String(n)} ${"boat ".repeat(60)}`,
        at: at(n),
        sources: [],
      })
    for (const [question, answer] of [
      ["Why is the sky blue?", "First."],
      ["Why is the sea blue?", "Second."],
    ])
      expect(await (await post("/ask", { question })).json()).toMatchObject({
        answer,
      })
    // One summary, then a route and a reply for each question.
    const users = model
      .completions()
      .map((c) => c.turns.find((t) => t.role === "user")?.content ?? "")
    expect(users.map((u) => u.includes("Summarize the turns above."))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ])
    expect(users[4]).toContain("They spoke of boats.")
  }, 30_000)

  it("reads the owner's time zone for every question, whichever way it is asked", async () => {
    const plan = JSON.stringify({ terms: ["invoice"], wants: "find" })
    const none = JSON.stringify({ result: "none", reason: "nothing to do" })
    const turn = [SEARCH, "Paid [M1]."]
    await serve([...turn, ...turn, plan, "Paid [M1].", none])
    // 8:30 PM on Christmas Eve in New York.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T01:30Z") })
    const question = "Was the invoice paid?"
    await post("/ask", { question })
    await plane.profile.updateProfile({
      displayName: "Test Owner",
      timezone: "America/New_York",
    })
    await post("/ask", { question })
    await post("/voice/turn", { transcript: question })
    await post("/proposals", { text: "Add a to-do to buy milk" })
    const prompts = model
      .completions()
      .map((c) => c.turns.find((t) => t.role === "user")?.content ?? "")
    // With no zone set, the day is counted in UTC as everywhere else.
    expect(prompts[0]).toContain("Today is Friday, 2026-12-25.\n")
    expect(prompts[2]).toContain("Today is Thursday, 2026-12-24.\n")
    expect(prompts[2]).toContain("[user Thu, Dec 24, 2026, 8:30 PM] ")
    expect(prompts[4]).toContain("Today is Thursday, 2026-12-24.\n")
    expect(prompts[6]).toContain(
      "It is now Thursday, December 24, 2026, 8:30 PM (America/New_York)."
    )
  }, 30_000)

  /** A conversation one answer short of a summary. */
  const nearlyDue = async () => {
    for (let n = 0; n < 14; n++)
      await plane.conversation?.appendTurn("ask", {
        id: `old-${String(n)}`,
        role: n % 2 === 0 ? "user" : "assistant",
        text: `${String(n)} ${"boat ".repeat(60)}`,
        at: new Date(Date.UTC(2030, 0, 1, 0, n)).toISOString(),
        sources: [],
      })
  }
  const LONG_ANSWER = "boat ".repeat(120)

  /** The owner's turn of every prompt the model was sent. */
  const asked = () =>
    model
      .completions()
      .map((c) => c.turns.find((t) => t.role === "user")?.content ?? "")

  it("a summary that an answer made due is written after it, before the next question", async () => {
    const summary = JSON.stringify({ summary: "They spoke of boats." })
    await serve([CHAT, LONG_ANSWER, summary, CHAT, { deltas: ["Second."] }])
    await nearlyDue()
    const ask = async (question: string): Promise<unknown> =>
      (await post("/ask", { question })).json()
    await ask("Why is the sky blue?")
    await vi.waitFor(
      () => expect(plane.conversation?.digestStart("ask")).toBeDefined(),
      { timeout: 10_000 }
    )
    expect(asked().at(-1)).toContain("Summarize the turns above.")
    expect(await ask("Why is the sea blue?")).toMatchObject({
      answer: "Second.",
    })
    expect(
      asked().map((u) => u.includes("Summarize the turns above."))
    ).toEqual([false, false, true, false, false])
  }, 30_000)

  /** What a request takes when the model is free at once: less than the queue's own grace. */
  const AT_ONCE_MS = 1_500
  const timed = async (request: Promise<Response>) => {
    const started = performance.now()
    const body: unknown = await (await request).json()
    expect(performance.now() - started).toBeLessThan(AT_ONCE_MS)
    return body
  }
  /** A reply that never ends, and when the model has begun it. */
  const endless = (text: string) => {
    let writing: () => void = () => undefined
    const begun = new Promise<void>((resolve) => (writing = resolve))
    return {
      begun,
      reply: { deltas: [text], hang: true, onFirstChunk: () => writing() },
    }
  }
  const open = () =>
    ownerFetch(`http://127.0.0.1:${String(api.port)}/conversations`)

  it("a question cuts off the summary being written ahead of it, and writes it itself", async () => {
    const early = endless('{"summary')
    const summary = JSON.stringify({ summary: "They spoke of boats." })
    await serve([CHAT, LONG_ANSWER, early.reply, summary, CHAT, "Second."])
    await nearlyDue()
    await post("/ask", { question: "Why is the sky blue?" })
    await early.begun
    expect(
      await timed(post("/ask", { question: "Why is the sea blue?" }))
    ).toMatchObject({ answer: "Second." })
    expect(plane.conversation?.digestStart("ask")?.summary).toContain(
      "They spoke of boats."
    )
    // Routed with the summary it wrote, as it would be with one written ahead.
    expect(asked().at(-2)).toContain("They spoke of boats.")
  }, 30_000)

  it("the local model reads what every question begins with when the app opens, once", async () => {
    await serve([".", ".", ".", ".", "."])
    expect((await open()).status).toBe(200)
    await vi.waitFor(() => expect(model.completions()).toHaveLength(5), {
      timeout: 10_000,
    })
    expect(new Set(asked())).toEqual(new Set(["."]))
    await open()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(model.completions()).toHaveLength(5)
  }, 30_000)

  it("a list that was asked for wrongly has the model read nothing", async () => {
    await serve([])
    const wrong = `http://127.0.0.1:${String(api.port)}/conversations?limit=x`
    expect((await ownerFetch(wrong)).status).toBe(422)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(model.completions()).toHaveLength(0)
  }, 30_000)

  it.each([
    ["a question", "/ask", { question: "Why is the sky blue?" }],
    ["a voice turn", "/voice/turn", { transcript: "Was the invoice paid?" }],
  ])(
    "%s cuts off what the model reads as the app opens",
    async (_, path, body) => {
      const early = endless(".")
      const plan = JSON.stringify({ terms: ["invoice"], wants: "find" })
      await serve(
        path === "/ask"
          ? [early.reply, CHAT, "Because."]
          : [early.reply, plan, "Paid [M1]."]
      )
      await open()
      await early.begun
      expect(await timed(post(path, body))).toMatchObject({
        status: "answered",
      })
      expect(asked()).toHaveLength(3)
    },
    30_000
  )

  it("closing cuts off what runs early", async () => {
    const early = endless(".")
    await serve([early.reply])
    await open()
    await early.begun
    await api.close()
    const queue = await plane.getInferenceQueue()
    const started = performance.now()
    await queue.run("foreground", () => Promise.resolve())
    expect(performance.now() - started).toBeLessThan(AT_ONCE_MS)
    api = { ...api, close: () => Promise.resolve() }
  }, 30_000)
})

describe("what the owner told eido", () => {
  const MEMORY = "I prefer short answers"
  const kept = (words = MEMORY, asks = false) =>
    JSON.stringify({ items: [{ words, replaces: null }], asks })
  const memories = async (path = "", method = "GET", body?: unknown) =>
    ownerFetch(`http://127.0.0.1:${String(api.port)}/memories${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
  /** Deletes a memory as the list does, with the words that it shows. */
  const forget = (id: string) =>
    memories(`/${id}`, "DELETE", {
      was: plane.memories?.list().find((one) => one.id === id)?.text,
    })
  const prompts = () =>
    model.completions().map((c) => c.turns.map((t) => t.content).join("\n"))

  it("is kept from the chat, said so, used for the next answer, and gone after Undo", async () => {
    await serve([kept(), CHAT, "Scattering.", CHAT, "Reflection, and more."])
    const saved: unknown = await (
      await post("/ask", {
        question: `Remember that ${MEMORY}.`,
        typed: true,
      })
    ).json()
    expect(saved).toMatchObject({ remembered: [{ text: MEMORY }] })
    const [memory] = plane.memories?.list() ?? []
    expect(memory).toMatchObject({ text: MEMORY, origin: "chat" })

    await post("/ask", { question: "Why is the sky blue?" })
    expect(prompts().at(-1)).toContain(MEMORY)
    expect((await forget(memory?.id ?? "")).status).toBe(204)
    expect(await (await memories()).json()).toMatchObject({ memories: [] })

    // Not the memory, nor the turns that said it or were written with it.
    await post("/ask", { question: "Why is the sea blue?" })
    for (const prompt of prompts().slice(-2)) {
      expect(prompt).not.toContain(MEMORY)
      expect(prompt).not.toContain("Scattering.")
    }
    expect(plane.conversation?.searchConversations("short answers")).toEqual([])
    // The owner still reads what they wrote.
    expect(turns()?.[0]).toEqual(["user", `Remember that ${MEMORY}.`])
  }, 30_000)

  it("is not saved from a question that nobody saw typed, streamed or not", async () => {
    await serve([kept()])
    const question = `Remember that ${MEMORY}.`
    const said = "I only remember what you type yourself."
    expect(await (await post("/ask", { question })).text()).toContain(said)
    expect(await (await post("/ask", { question }, STREAM)).text()).toContain(
      said
    )
    expect(plane.memories?.list()).toEqual([])
    await (await post("/ask", { question, typed: true }, STREAM)).text()
    expect(plane.memories?.list()).toHaveLength(1)
  }, 30_000)

  it("invariant: is said to be kept, with nothing quoted from a text that went meanwhile", async () => {
    await serve([kept("I like tea", true), SEARCH, "Paid [M1]."])
    const words = "I paid the invoice, the invoice is done."
    const sha256 = createHash("sha256").update(words).digest("hex")
    ingestBatch(plane.db, {
      connector: "messages",
      stream: "messages",
      documents: [
        {
          sha256,
          source: "messages",
          sourceRef: "text-1",
          mime: "application/x-eido-message",
          entityId: "entity-test",
          body: words,
          occurredAt: "2030-01-05T00:00:00.000Z",
        },
      ],
      heads: [{ source: "messages", sourceRef: "text-1", sha256 }],
      nextCursor: "{}",
    })
    const store = plane.conversation
    if (store === undefined) throw new Error("no conversation store")
    const append = store.appendTurn.bind(store)
    vi.spyOn(store, "appendTurn").mockImplementation((...turn) => {
      if (turn[1].role === "assistant")
        purgeSourceRef(plane.db, "messages", "text-1")
      return append(...turn)
    })
    const response = await post("/ask", {
      question: "Remember that I like tea. Is the invoice paid?",
      typed: true,
    })
    const answer: unknown = await response.json()
    expect(answer).toMatchObject({
      answer:
        "I’ll remember that. I couldn’t answer the rest. Please ask it again.",
      citations: [],
      remembered: [{ text: "I like tea" }],
    })
    expect(JSON.stringify(answer)).not.toContain("Paid")
  }, 30_000)

  const SUMMARY = JSON.stringify({ summary: "They spoke of boats." })
  /** A long thread whose first turn said the memory; its id. */
  async function longThread(): Promise<string> {
    const saved = await plane.memories?.save(MEMORY, {
      origin: "chat",
      turn: "old-0",
    })
    for (let n = 0; n < 20; n++)
      await plane.conversation?.appendTurn("ask", {
        id: `old-${String(n)}`,
        role: n % 2 === 0 ? "user" : "assistant",
        text: `${n === 0 || n === 16 ? MEMORY : String(n)} ${"boat ".repeat(60)}`,
        at: new Date(Date.UTC(2030, 0, 1, 0, n)).toISOString(),
        sources: [],
      })
    if (saved?.ok !== true) throw new Error("not kept")
    await plane.memories?.used("old-16", [saved.memory.id])
    return saved.memory.id
  }
  const sent = () => requests.map(({ kind, onMac }) => [kind, onMac])

  it("keeps every request of a turn on this Mac once an earlier turn said it", async () => {
    const propose = JSON.stringify({ route: "propose" })
    const none = JSON.stringify({ result: "intents", intents: [] })
    await serve([SUMMARY, propose, none])
    await longThread()
    await post("/ask", { question: "Add a to-do to buy milk" })
    expect(sent()).toEqual([
      ["conversation.compact", true],
      ["ask.route", true],
      ["propose.intents", true],
    ])
  }, 30_000)

  it("keeps the summary that an answer made due on this Mac as well", async () => {
    await serve([SUMMARY, CHAT, "boat ".repeat(1_500), SUMMARY, SUMMARY])
    await longThread()
    await post("/ask", { question: "Why is the sky blue?" })
    await vi.waitFor(
      () => expect(sent().at(-1)?.[0]).toBe("conversation.compact"),
      { timeout: 10_000 }
    )
    expect(sent().map(([kind]) => kind)).toContain("ask.chat")
    expect(sent().map(([, onMac]) => onMac)).not.toContain(undefined)
  }, 30_000)

  it("proposes on this Mac when the request itself says something to keep", async () => {
    const none = JSON.stringify({ result: "intents", intents: [] })
    await serve([JSON.stringify({ route: "propose" }), none])
    await post("/ask", {
      question: "Remember that I like tea. Add a to-do to buy milk",
    })
    expect(sent()).toEqual([
      ["ask.route", true],
      ["propose.intents", true],
    ])
  }, 30_000)

  it("keeps /compact and the idle summary of such a thread on this Mac, and no other", async () => {
    const tick = vi.spyOn(globalThis, "setInterval")
    await serve([SUMMARY])
    const sweep = tick.mock.calls
      .filter(([, ms]) => ms === CONVERSATION_DIGEST_SWEEP_INTERVAL_MS)
      .at(-1)?.[0]
    if (typeof sweep !== "function") throw new Error("missing digest timer")
    await longThread()
    await post("/ask", { question: "/compact" })
    expect(sent()).toEqual([["conversation.compact", true]])

    await plane.conversation?.appendTurn("other", {
      id: "other-0",
      role: "user",
      text: "Why is the sky blue?",
      at: "2030-01-01T00:00:00.000Z",
      sources: [],
    })
    plane.db.exec("UPDATE conversations SET last_activity_at = '2020-01-01'")
    requests = []
    sweep()
    const summedUp = (id: string) =>
      plane.conversation?.getConversationDigest(id)?.parentRawFingerprint ===
      plane.conversation?.fingerprint(id)
    await vi.waitFor(
      () => expect(["ask", "other"].filter(summedUp)).toHaveLength(2),
      10_000
    )
    const about = (words: string) =>
      requests
        .filter(({ messages }) => JSON.stringify(messages).includes(words))
        .map(({ onMac }) => onMac)
    expect(new Set(about("boat"))).toEqual(new Set([true]))
    expect(about("sky")).toEqual([undefined])
  }, 30_000)

  it.each([
    // Summed up again, from the turns that remain.
    ["conversation.compact", [SUMMARY, SUMMARY]],
    ["ask.route", [SUMMARY]],
  ])(
    "is in no prompt built after it was deleted during %s, nor is what said it",
    async (during, summaries) => {
      await serve([...summaries, CHAT, "Because of scattering."])
      const id = await longThread()
      onRequest = async ({ kind }) => {
        if (kind !== during || plane.memories?.list().length === 0) return
        expect((await forget(id)).status).toBe(204)
      }
      await post("/ask", { question: "Why is the sky blue?" })
      const at = requests.findIndex(({ kind }) => kind === during)
      expect(prompts()[at]).toContain(during === "ask.route" ? "sky" : MEMORY)
      const after = prompts().slice(at + 1)
      expect(after.length).toBeGreaterThan(0)
      for (const prompt of after) {
        expect(prompt).not.toContain(MEMORY)
        // Written before the deletion, from the turn that said it.
        if (during === "ask.route") expect(prompt).not.toContain("spoke of")
      }
      // Nor does a later question read this answer.
      const last = plane.conversation?.getTurns("ask").at(-1)
      expect(last?.text).toBe("Because of scattering.")
      expect(plane.conversation?.turnsForModel("ask")).not.toContainEqual(last)
    },
    30_000
  )

  it("shapes a spoken answer, and is never saved by voice", async () => {
    const plan = JSON.stringify({ terms: ["invoice"], wants: "find" })
    await serve([plan, "Paid [M1]."])
    await plane.memories?.save(MEMORY, { origin: "list" })
    await post("/voice/turn", { transcript: "Was the invoice paid?" })
    expect(prompts().at(-1)).toContain(MEMORY)
    await post("/voice/turn", { transcript: "Remember that I like tea" })
    expect(plane.memories?.list().map(({ text }) => text)).toEqual([MEMORY])
  }, 30_000)

  it("shapes what the request box proposes", async () => {
    await serve([JSON.stringify({ result: "intents", intents: [] })])
    await plane.memories?.save(MEMORY, { origin: "list" })
    await post("/proposals", { text: "Add a to-do to buy milk" })
    expect(prompts().at(-1)).toContain(MEMORY)
  }, 30_000)

  describe("in words that no link tells of", () => {
    const PEANUTS = "I am allergic to peanuts"
    const known = async () => {
      const saved = await plane.memories?.save(PEANUTS, { origin: "list" })
      if (saved?.ok !== true) throw new Error("not kept")
      return saved.memory.id
    }

    it.each([
      ["asked to be forgotten", `Forget that ${PEANUTS}`, []],
      ["repeated by a pasted question", `${PEANUTS}, are they nuts?`, [CHAT]],
    ])(
      "%s, is gone from later prompts and the search once it is deleted",
      async (_, question, before) => {
        await serve([...before, "They are legumes.", CHAT, "Scattering."])
        const id = await known()
        await post("/ask", { question })
        expect((await forget(id)).status).toBe(204)
        const asked = requests.length
        await post("/ask", { question: "Why is the sky blue?" })
        for (const { messages } of requests.slice(asked))
          expect(JSON.stringify(messages)).not.toMatch(/peanuts|legumes/u)
        expect(requests.length).toBeGreaterThan(asked)
        expect(plane.conversation?.searchConversations("peanuts")).toEqual([])
      },
      30_000
    )

    it("said before they were added to the list, are gone too", async () => {
      await serve([CHAT, "Avoid satay.", CHAT, "Scattering."])
      await post("/ask", { question: `${PEANUTS}, what can I eat?` })
      expect(sent()).toEqual([
        ["ask.route", undefined],
        ["ask.chat", undefined],
      ])
      const id = await known()
      await forget(id)
      await post("/ask", { question: "Why is the sky blue?" })
      expect(prompts().slice(2).join()).toContain("sky")
      expect(prompts().slice(2).join()).not.toMatch(/peanuts|satay/u)
    }, 30_000)

    it("keep the plan of an untyped question, and every later turn that reads it, on this Mac", async () => {
      const plan = JSON.stringify({ terms: ["peanuts"], wants: "find" })
      await serve([CHAT, plan, CHAT, "Because of scattering."])
      await known()
      await post("/ask", {
        question: `${PEANUTS}. Did Cleo mail about that on Friday?`,
      })
      // A chat route that names a person and a day becomes a search with its own plan.
      expect(sent()).toEqual([
        ["ask.route", true],
        ["ask.plan", true],
      ])
      requests = []
      await post("/ask", { question: "Why is the sky blue?" })
      expect(sent()).toEqual([
        ["ask.route", true],
        ["ask.chat", true],
      ])
    }, 30_000)
  })

  it("is said to be kept although the answer could not be stored", async () => {
    await serve([kept()])
    const log = vi.spyOn(plane, "log")
    const append = plane.conversation?.appendTurn.bind(plane.conversation)
    if (plane.conversation === undefined || append === undefined)
      throw new Error("no conversation store")
    plane.conversation.appendTurn = (id, turn) =>
      turn.role === "assistant"
        ? Promise.reject(new Error("disk full"))
        : append(id, turn)
    const response = await post("/ask", {
      question: `Remember that ${MEMORY}.`,
      typed: true,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      answer: "I’ll remember that.",
      remembered: [{ text: MEMORY }],
    })
    expect(log).toHaveBeenCalledWith("ask_answer_not_stored")

    // With nothing kept there is nothing that must be heard.
    expect((await post("/ask", { question: "Forget everything" })).status).toBe(
      503
    )
  }, 30_000)

  describe("is the owner's alone", () => {
    const keys = generateKeyPairSync("ed25519")
    const roleKey = {
      EIDO_CORE_ROLE_PUBLIC_KEY: keys.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    }
    const as = (role: "owner" | "assistant") => {
      const payload = Buffer.from(
        JSON.stringify({
          sub: `auth0|${role}`,
          role,
          permissions: ["ask:query", "draft:create"],
          exp: 4_000_000_000,
        })
      ).toString("base64url")
      const signature = sign(null, Buffer.from(payload), keys.privateKey)
      return {
        cookie: `${ROLE_COOKIE}=${payload}.${signature.toString("base64url")}`,
      }
    }

    it("so another role's question reads neither, and adds nothing to the owner's chat", async () => {
      await serve([CHAT, "First.", CHAT, "Second."], undefined, roleKey)
      await plane.memories?.save(MEMORY, { origin: "list" })
      const owner = { question: "Why is the sky blue?" }
      await post("/ask", owner, as("owner"))
      const before = turns()
      const answer = await post(
        "/ask",
        { question: "What did we talk about?", typed: true },
        as("assistant")
      )
      expect(await answer.json()).toMatchObject({ answer: "Second." })
      expect(prompts()).toHaveLength(4)
      for (const prompt of prompts().slice(2)) {
        expect(prompt).not.toContain(MEMORY)
        expect(prompt).not.toMatch(/sky blue|First\./u)
      }
      expect(turns()).toEqual(before)
      const compact = await post(
        "/ask",
        { question: "/compact" },
        as("assistant")
      )
      expect(await compact.json()).toMatchObject({
        answer: "Nothing to compact yet",
      })
    }, 30_000)

    it("so another role's question to a collection's thread searches that collection only", async () => {
      await serve([SEARCH], undefined, roleKey)
      plane.db
        .prepare(
          "INSERT INTO collections (id, name, created_at) VALUES ('c1', 'Empty', '2030-01-01T00:00:00Z')"
        )
        .run()
      const thread = await plane.conversation?.createConversation({
        collectionId: "c1",
      })
      const answer = await post(
        "/ask",
        {
          question: "When was the invoice paid?",
          conversationId: thread?.id,
        },
        as("assistant")
      )
      expect(await answer.json()).toMatchObject({
        status: "no_match",
        coverage: { searched: 0 },
      })
    }, 30_000)
  })
})
