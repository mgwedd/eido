import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CoreApi } from "./api/index"
import { ingestBatch } from "./index/ingest"
import { startStubModelServer } from "./inference/stub-server"
import { fakeGate } from "./propose/propose.test-support"
import type { StubModelServer, StubReply } from "./inference/stub-server"
import { dataPlaneConfig, runDataPlane, serveDataPlane } from "./main"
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-ask-"))
  onProposal = () => Promise.resolve()
})

afterEach(async () => {
  await api.close()
  await plane.close()
  await model.close()
  rmSync(dir, { recursive: true, force: true })
})

async function serve(
  replies: (string | StubReply)[],
  freshen: () => Promise<void> = () => Promise.resolve()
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
  }
  const config = dataPlaneConfig(env)
  const running = runDataPlane(config, env)
  const gate = fakeGate()
  proposals = gate.proposals
  plane = {
    ...running,
    freshen,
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
  api = await serveDataPlane(plane, config.api)
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(api.port)}${path}`, {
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
})

describe("what the owner told eido", () => {
  const MEMORY = "I prefer short answers"
  const kept = (words = MEMORY, asks = false) =>
    JSON.stringify({ items: [{ words, replaces: null }], asks })
  const memories = async (path = "", method = "GET", body?: unknown) =>
    fetch(`http://127.0.0.1:${String(api.port)}/memories${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
  const prompts = () =>
    model.completions().map((c) => c.turns.map((t) => t.content).join("\n"))

  it("is kept from the chat, said so, used for the next answer, and gone after Undo", async () => {
    await serve([kept(), CHAT, "Scattering.", CHAT, "Reflection, and more."])
    const saved: unknown = await (
      await post("/ask", { question: `Remember that ${MEMORY}.` })
    ).json()
    expect(saved).toMatchObject({ remembered: [{ text: MEMORY }] })
    const [memory] = plane.memories?.list() ?? []
    expect(memory).toMatchObject({ text: MEMORY, origin: "chat" })

    await post("/ask", { question: "Why is the sky blue?" })
    expect(prompts().at(-1)).toContain(MEMORY)
    expect((await memories(`/${memory?.id ?? ""}`, "DELETE")).status).toBe(204)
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
})
