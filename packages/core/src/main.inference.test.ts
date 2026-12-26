import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InferenceBucket } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MIRA,
  MIRA_CHAT,
  syncTexts,
  text,
} from "./connectors/messages/messages.test-support"
import { ownerFetch, serveSignedIn } from "./api/session.test-support"
import { markSentComplete } from "./connectors/mail/sent"
import { markLookedThrough } from "./extraction/extraction.test-support"
import { ingestBatch } from "./index/ingest"
import { startFakeHelper } from "./inference/fake-on-device-helper.test-support"
import type { FakeHelper } from "./inference/fake-on-device-helper.test-support"
import { startStubModelServer } from "./inference/stub-server"
import type { StubModelServer } from "./inference/stub-server"
import { ANSWER_SYSTEM } from "./ask/ask"
import { PLAN_SYSTEM } from "./ask/plan"
import { ROUTE_SYSTEM } from "./ask/route"
import {
  DATA_PLANE_ENV,
  DATA_PLANE_LOG_FILE,
  dataPlaneConfig,
  dataPlaneEnv,
  onDeviceSocketPath,
  runDataPlane,
} from "./main"
import type { DataPlane } from "./main"

// The data plane's inference queue is built over the routed client (#1065, #1068): the signed
// bucket list the gate serves decides which provider answers each request.

let dir: string
let gate: FakeGate | undefined
let model: StubModelServer | undefined
let small: StubModelServer | undefined
let helper: FakeHelper | undefined
let plane: DataPlane | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-inference-"))
})

afterEach(async () => {
  await plane?.close()
  plane = undefined
  await gate?.close()
  gate = undefined
  await model?.close()
  model = undefined
  await small?.close()
  small = undefined
  await helper?.close()
  helper = undefined
  rmSync(dir, { recursive: true, force: true })
})

type FakeGate = {
  socketPath: string
  /** Request lines (`POST /inference/remote`) the gate received, in order. */
  seen: string[]
  /** JSON bodies of the `POST /inference/remote` requests. */
  remoteBodies: unknown[]
  /** JSON bodies of the `POST /intents` requests, each of which it stores as waiting. */
  proposals: unknown[]
  /** Hands core a remote assistant's question and resolves with core's answer. */
  askAssistant: (question: string) => Promise<unknown>
  close: () => Promise<void>
}

const ASSISTANT_JOB = "00000000-0000-4000-8000-000000000001"
const REMOTE_PLAN = JSON.stringify({ terms: ["invoice"], wants: "find" })
/** The local router's reply: a search route carrying its own plan (#1286). */
const ROUTE_SEARCH = JSON.stringify({
  route: "search",
  terms: ["invoice"],
  wants: "find",
})

/** A route reply that does not parse, so the turn runs a search with its own plan step. */
const UNUSABLE_ROUTE = "not a route"

/**
 * A gate on a Unix socket that serves the bucket list and a remote reply, holds core's poll for a
 * remote assistant's work until a test asks something, and 404s the rest.
 */
async function startFakeGate(buckets: InferenceBucket[]): Promise<FakeGate> {
  const seen: string[] = []
  const remoteBodies: unknown[] = []
  const proposals: unknown[] = []
  let holdPoll: (response: ServerResponse) => void = () => undefined
  const poll = new Promise<ServerResponse>((resolve) => (holdPoll = resolve))
  let answered: (answer: unknown) => void = () => undefined
  const assistantAnswer = new Promise<unknown>(
    (resolve) => (answered = resolve)
  )
  const server: Server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => (body += chunk))
    request.on("end", () => {
      const line = `${request.method ?? ""} ${request.url ?? ""}`
      seen.push(line)
      response.setHeader("content-type", "application/json")
      if (line === "GET /inference/routes") {
        response.end(JSON.stringify({ buckets }))
      } else if (line === "POST /inference/remote") {
        remoteBodies.push(JSON.parse(body) as unknown)
        response.end(
          JSON.stringify({
            text: REMOTE_PLAN,
            bucket: "plans",
            vendor: "anthropic",
            model: "model-a",
            inputTokens: 40,
            outputTokens: 12,
          })
        )
      } else if (line === "POST /intents") {
        proposals.push(JSON.parse(body) as unknown)
        response.writeHead(201)
        response.end(
          JSON.stringify({ id: "int-1", tier: "approval", state: "pending" })
        )
      } else if (line.startsWith("GET /assistant/work")) {
        holdPoll(response)
      } else if (line === `POST /assistant/work/${ASSISTANT_JOB}`) {
        answered(JSON.parse(body))
        response.end("{}")
      } else {
        response.writeHead(404)
        response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
      }
    })
  })
  const socketPath = join(dir, "gate.sock")
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    seen,
    remoteBodies,
    proposals,
    askAssistant: async (question) => {
      const held = await poll
      held.end(
        JSON.stringify({
          jobs: [{ id: ASSISTANT_JOB, job: { kind: "ask", question } }],
        })
      )
      return assistantAnswer
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Which Ask step each local completion was, read from its system turn. */
function localSteps(model: StubModelServer): string[] {
  const systems: [string, string][] = [
    ["ask.route", ROUTE_SYSTEM],
    ["ask.plan", PLAN_SYSTEM],
    ["ask.answer", ANSWER_SYSTEM],
  ]
  return model.completions().map((completion) => {
    const system = completion.turns.find((t) => t.role === "system")?.content
    return (
      systems.find(([, text]) => system?.includes(text) === true)?.[0] ??
      "other"
    )
  })
}

/** The local model's replies in order (route, plan, answer), as llama-server would send them. */
async function startLocalModel(
  replies: string[]
): Promise<{ model: StubModelServer; port: string }> {
  const started = await startStubModelServer({
    contextTokens: 8192,
    replies: replies.map((text) => ({ deltas: [text] })),
  })
  return { model: started, port: new URL(started.url).port }
}

/** A plane with one indexed message the question finds, asked once. */
async function askPlane(
  env: Record<string, string>,
  ask: object = { question: "When was the invoice paid?" }
) {
  const served = await servePlane(env)
  const answered = await served.ask(ask)
  await served.close()
  return answered
}

/** That plane served on an ephemeral port, for a test that asks more than once. */
async function servePlane(env: Record<string, string>) {
  const config = dataPlaneConfig({
    EIDO_DATA_DIR: join(dir, "data"),
    EIDO_CORE_PORT: "0",
    ...env,
  })
  plane = runDataPlane(config, env)
  plane.db
    .prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
    )
    .run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
  plane.db
    .prepare("INSERT INTO default_entity (id, entity_id) VALUES (1, ?)")
    .run("entity-test")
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
  const api = await serveSignedIn(plane, config.api)
  return {
    close: () => api.close(),
    ask: async (ask: object = { question: "When was the invoice paid?" }) => {
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ask),
        }
      )
      const answer: unknown = await response.json()
      return { status: response.status, answer }
    },
  }
}

const PLAN_BUCKET: InferenceBucket = {
  name: "plans",
  kinds: ["ask.plan"],
  provider: { vendor: "anthropic", model: "model-a" },
}

const APPLE_BUCKET: InferenceBucket = {
  name: "plans-on-device",
  kinds: ["ask.plan"],
  provider: "apple-on-device",
}

const ANSWERED = {
  status: "answered",
  answer: "The invoice was paid [M1].",
  citations: [{ tag: "M1", sourceRef: "gm-1" }],
}

describe("the data plane's inference queue", () => {
  it("runs Ask on the local model alone when the gate holds no buckets", async () => {
    gate = await startFakeGate([])
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    // With no ask.plan bucket the router's plan stands: no plan step.
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(gate.seen).toContain("GET /inference/routes")
    expect(gate.seen).not.toContain("POST /inference/remote")
  })

  it("runs Ask on the local model when the gate cannot be reached", async () => {
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
  })

  it("sends the plan step through the gate under a signed ask.plan bucket on a routed search turn, keeping the route and answer steps local", async () => {
    gate = await startFakeGate([PLAN_BUCKET])
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(gate.remoteBodies).toHaveLength(1)
    expect(gate.remoteBodies[0]).toMatchObject({ kind: "ask.plan" })
    // The router only picked the route; the assigned model still wrote the plan. The answer
    // step's material never leaves the Mac.
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
  })

  // What the owner agreed to on their device goes with each question, beside the signed list.
  it.each([
    [[], 0],
    [["openai"], 0],
    [["openai", "anthropic"], 1],
  ])(
    "asks no vendor but those the question names: %j",
    async (outside, remoteCalls) => {
      gate = await startFakeGate([PLAN_BUCKET])
      const local = await startLocalModel([
        ROUTE_SEARCH,
        "The invoice was paid [M1].",
      ])
      model = local.model

      const { status, answer } = await askPlane(
        {
          EIDO_GATE_SOCKET: gate.socketPath,
          EIDO_LLAMA_HOST: "127.0.0.1",
          EIDO_LLAMA_PORT: local.port,
        },
        { question: "Was the invoice paid?", outside }
      )

      expect(status).toBe(200)
      expect(answer).toMatchObject(ANSWERED)
      expect(gate.remoteBodies).toHaveLength(remoteCalls)
      expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    }
  )

  it("runs the plan step locally when the gate refuses the remote call", async () => {
    gate = await startFakeGate([PLAN_BUCKET])
    // The gate fails every remote call: the fake answers 404 for it.
    const refusing = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
    })
    await gate.close()
    const socketPath = join(dir, "gate.sock")
    await new Promise<void>((resolve) => refusing.listen(socketPath, resolve))
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model
    try {
      const { status, answer } = await askPlane({
        EIDO_GATE_SOCKET: socketPath,
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: local.port,
      })
      expect(status).toBe(200)
      expect(answer).toMatchObject(ANSWERED)
      // The bucket list cannot be read either, so the local router's plan is used.
      expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    } finally {
      await plane?.close()
      plane = undefined
      refusing.closeAllConnections()
      await new Promise<void>((resolve) => refusing.close(() => resolve()))
    }
  })
})

describe("a change asked for in Ask", () => {
  const TODO = { kind: "things.add_todo", args: { title: "Water the plants" } }

  it.each([
    [{ spoken: true }, { spoken: true }],
    [{ spoken: false }, {}],
    [{}, {}],
  ])("with %j reaches the gate with %j", async (asked, marked) => {
    gate = await startFakeGate([])
    const local = await startLocalModel([
      JSON.stringify({ route: "propose" }),
      JSON.stringify({ result: "intents", intents: [TODO] }),
    ])
    model = local.model
    const { status, answer } = await askPlane(
      {
        EIDO_GATE_SOCKET: gate.socketPath,
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: local.port,
      },
      { question: "Add a to-do to water the plants", ...asked }
    )
    expect(status).toBe(200)
    expect(answer).toMatchObject({ route: "propose" })
    expect(gate.proposals).toEqual([
      {
        intent: TODO,
        origin: "reactive",
        sources: expect.any(Object) as unknown,
        ...marked,
      },
    ])
  })

  describe("sent again", () => {
    const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
    const ASKED = { question: "Add a to-do to water the plants", askId: ID }

    /** Core's API over a plane whose model writes `replies`; `restart` forgets what it remembers. */
    async function served(replies: string[]) {
      gate = await startFakeGate([])
      const local = await startLocalModel(replies)
      model = local.model
      const env = {
        EIDO_GATE_SOCKET: gate.socketPath,
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: local.port,
      }
      const config = dataPlaneConfig({
        EIDO_DATA_DIR: join(dir, "data"),
        EIDO_CORE_PORT: "0",
        ...env,
      })
      const running = (plane = runDataPlane(config, env))
      let api = await serveSignedIn(running, config.api)
      return {
        turns: () => running.conversation?.getTurns("ask") ?? [],
        restart: async () => {
          await api.close()
          api = await serveSignedIn(running, config.api)
        },
        close: () => api.close(),
        post: async (path: string, body: object) => {
          const url = `http://127.0.0.1:${String(api.port)}${path}`
          const response = await ownerFetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
          const answer: unknown = await response.json()
          return { status: response.status, answer }
        },
      }
    }

    const PROPOSE = JSON.stringify({ route: "propose" })
    const PROPOSED = JSON.stringify({ result: "intents", intents: [TODO] })

    it("with its askId proposes once, and is unconfirmed after a restart", async () => {
      const core = await served([PROPOSE, PROPOSED, PROPOSE, PROPOSED])
      const first = await core.post("/ask", ASKED)
      expect(first.status).toBe(200)
      expect(await core.post("/ask", ASKED)).toEqual(first)
      await core.restart()
      expect(await core.post("/ask", ASKED)).toMatchObject({
        status: 503,
        answer: { error: { code: "unconfirmed" } },
      })
      expect(gate?.proposals).toHaveLength(1)
      expect(core.turns().map(({ id, role }) => [role, id === ID])).toEqual([
        ["user", true],
        ["assistant", false],
      ])
      await core.close()
    })

    it("after a failure that proposed nothing runs again, with the question in the thread once", async () => {
      const core = await served([PROPOSE, PROPOSED, PROPOSE, PROPOSED])
      await gate?.close()
      expect(await core.post("/ask", ASKED)).toMatchObject({
        status: 503,
        answer: { error: { code: "gate_unavailable" } },
      })
      gate = await startFakeGate([])
      expect((await core.post("/ask", ASKED)).status).toBe(200)
      expect(gate.proposals).toHaveLength(1)
      expect(core.turns().map(({ role }) => role)).toEqual([
        "user",
        "assistant",
      ])
      const [, , routed] = model?.completions() ?? []
      const said = JSON.stringify(routed?.turns).split(ASKED.question)
      expect(said).toHaveLength(2)
      await core.close()
    })

    it("as a request with a pick keeps the mark that it was said aloud", async () => {
      const core = await served([PROPOSED])
      await core.post("/proposals", {
        text: ASKED.question,
        picks: { thingsList: "inbox" },
        spoken: true,
      })
      expect(gate?.proposals).toMatchObject([{ spoken: true }])
      await core.close()
    })
  })
})

describe("prepared replies", () => {
  it("are made unasked by the local model, never through a signed vendor bucket, and proposed to nobody", async () => {
    gate = await startFakeGate([
      {
        name: "replies",
        kinds: ["reply.prepare"],
        provider: { vendor: "anthropic", model: "model-a" },
      },
    ])
    const local = await startLocalModel([
      JSON.stringify({
        summary: ["Cleo asks for the paperwork."],
        ask: { text: "The paperwork", cite: "m1" },
        deadline: null,
        options: [{ outcome: "Send", body: "I will send it." }],
      }),
    ])
    model = local.model
    const env = {
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
      EIDO_REPLIES_CONFIG: JSON.stringify({
        me: ["owner@example.invalid"],
      }),
    }
    const config = dataPlaneConfig({
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_CORE_PORT: "0",
      ...env,
    })
    plane = runDataPlane(config, env)
    const { db } = plane
    db.prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
    ).run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
    ingestBatch(db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [
        {
          sha256: "b".repeat(64),
          source: "gmail",
          sourceRef: "gm-2",
          mime: "message/rfc822",
          entityId: "entity-test",
          title: "Paperwork",
          body: "Could you send me the paperwork?",
          occurredAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
          headers: { messageId: "<gm-2@example.invalid>", threadId: "t" },
          addresses: [
            { role: "from", address: "cleo.varn@example.invalid" },
            { role: "to", address: "owner@example.invalid" },
          ],
          mailFacts: { listUnsubscribe: false },
          mailboxId: "owner@example.invalid",
        },
      ],
      nextCursor: "{}",
    })
    markSentComplete(db, "gmail")
    const api = await serveSignedIn(plane, config.api)
    try {
      plane.scheduleReplyObligations()
      await vi.waitFor(
        async () => {
          const response = await ownerFetch(
            `http://127.0.0.1:${String(api.port)}/replies/prepared`
          )
          expect(await response.json()).toMatchObject({
            replies: [
              {
                state: "ready",
                preparation: {
                  to: "cleo.varn@example.invalid",
                  options: [{ body: "I will send it." }],
                },
              },
            ],
          })
        },
        { timeout: 20_000, interval: 50 }
      )
    } finally {
      await api.close()
    }
    expect(gate.seen).not.toContain("POST /inference/remote")
    expect(gate.seen.filter((line) => line.includes("intents"))).toEqual([])
  }, 30_000)

  const LADDER_REPLY = JSON.stringify({
    topic: "The ladder",
    summary: ["Mira asks for the ladder."],
    ask: { text: "Bring the ladder", cite: "m1" },
    deadline: null,
    options: [{ outcome: "Say yes", body: "Sure, will do" }],
  })

  /** Runs a plane with one text to answer until its reply is prepared. */
  async function prepareTextReply(env: Record<string, string>): Promise<void> {
    const config = dataPlaneConfig({
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_CORE_PORT: "0",
      ...env,
    })
    plane = runDataPlane(config, env)
    const { db } = plane
    db.prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
    ).run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
    await syncTexts(db, "entity-test", [
      text(
        "q",
        new Date(Date.now() - 3_600_000).toISOString(),
        "Can you bring the ladder?"
      ),
    ])
    const api = await serveSignedIn(plane, config.api)
    try {
      plane.scheduleReplyObligations()
      await vi.waitFor(
        async () => {
          const response = await ownerFetch(
            `http://127.0.0.1:${String(api.port)}/replies/prepared`
          )
          expect(await response.json()).toMatchObject({
            replies: [
              {
                state: "ready",
                preparation: {
                  to: MIRA,
                  subject: null,
                  options: [{ body: "Sure, will do" }],
                },
              },
            ],
          })
        },
        { timeout: 20_000, interval: 50 }
      )
      const waiting = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/texts/waiting`
      )
      expect(await waiting.json()).toMatchObject({
        conversations: [
          {
            chat: MIRA_CHAT,
            brief: { topic: "The ladder" },
            preparation: "ready",
            drafts: 1,
          },
        ],
        total: 1,
      })
    } finally {
      await api.close()
    }
  }

  it("of a text conversation are made by the local model only, with no mail account", async () => {
    gate = await startFakeGate([
      {
        name: "replies",
        kinds: ["reply.prepare"],
        provider: { vendor: "anthropic", model: "model-a" },
      },
    ])
    const local = await startLocalModel([LADDER_REPLY])
    model = local.model
    await prepareTextReply({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })
    expect(gate.seen).not.toContain("POST /inference/remote")
    expect(gate.seen.filter((line) => line.includes("intents"))).toEqual([])
  }, 30_000)
})

describe("the small local model (EIDO_LLAMA_SMALL_PORT)", () => {
  const ANSWER = "The invoice was paid [M1]."

  /** Why core gave a job of the small model to the main one, each time it did. */
  const skipped = (): string[] =>
    readFileSync(join(dir, "data", DATA_PLANE_LOG_FILE), "utf8")
      .split("\n")
      .filter((line) => line.includes("inference.small_model_skipped"))
      .map((line) => /"reason":"([^"]*)"/.exec(line)?.[1] ?? line)

  it("takes the short sorting step of a question, and the main model writes the answer", async () => {
    gate = await startFakeGate([])
    const main = await startLocalModel([ANSWER])
    model = main.model
    const second = await startLocalModel([ROUTE_SEARCH])
    small = second.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: main.port,
      EIDO_LLAMA_SMALL_PORT: second.port,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(second.model)).toEqual(["ask.route"])
    expect(localSteps(main.model)).toEqual(["ask.answer"])
  })

  it("can be down when core starts: the main model answers, nothing leaves the Mac, and it is used once it is up", async () => {
    gate = await startFakeGate([])
    const main = await startLocalModel([
      ROUTE_SEARCH,
      ANSWER,
      ANSWER,
      ROUTE_SEARCH,
      ANSWER,
    ])
    model = main.model
    const placeholder = await startLocalModel(["unused"])
    await placeholder.model.close()

    const served = await servePlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: main.port,
      EIDO_LLAMA_SMALL_PORT: placeholder.port,
    })
    try {
      expect((await served.ask()).answer).toMatchObject(ANSWERED)
      expect(localSteps(main.model)).toEqual(["ask.route", "ask.answer"])

      small = await startStubModelServer({
        port: Number(placeholder.port),
        contextTokens: 8192,
        replies: [{ deltas: [ROUTE_SEARCH] }],
      })
      expect((await served.ask()).answer).toMatchObject(ANSWERED)
      expect(localSteps(small)).toEqual(["ask.route"])
      expect(localSteps(main.model).at(-1)).toBe("ask.answer")

      await small.close()
      small = undefined
      expect((await served.ask()).answer).toMatchObject(ANSWERED)
      expect(localSteps(main.model).slice(-2)).toEqual([
        "ask.route",
        "ask.answer",
      ])
      expect(skipped()).toEqual(["unreachable", "unreachable"])
    } finally {
      await served.close()
    }
    expect(gate.seen).not.toContain("POST /inference/remote")
  }, 30_000)

  it("gets no prompt larger than its context: the main model answers instead", async () => {
    gate = await startFakeGate([])
    const main = await startLocalModel([ROUTE_SEARCH, ANSWER])
    model = main.model
    small = await startStubModelServer({
      contextTokens: 512,
      replies: [{ deltas: ["cut"] }],
    })

    const { answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: main.port,
      EIDO_LLAMA_SMALL_PORT: new URL(small.url).port,
    })

    expect(answer).toMatchObject(ANSWERED)
    expect(small.completions()).toEqual([])
    expect(localSteps(main.model)).toEqual(["ask.route", "ask.answer"])
    expect(skipped()).toEqual(["PromptTooLargeError"])
  })

  it("keeps its port when core re-runs itself with only the allowlisted variables", () => {
    expect(dataPlaneEnv({ EIDO_LLAMA_SMALL_PORT: "8081" })).toEqual({
      EIDO_LLAMA_SMALL_PORT: "8081",
    })
  })
})

describe("the on-device socket (EIDO_ON_DEVICE_SOCKET)", () => {
  it("runs a bucket naming apple-on-device on the local model when no socket is set", async () => {
    gate = await startFakeGate([APPLE_BUCKET])
    const local = await startLocalModel([
      UNUSABLE_ROUTE,
      REMOTE_PLAN,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    // The plan step the unusable route left runs on the local model in place of the absent helper.
    expect(localSteps(local.model)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
    expect(gate.seen).not.toContain("POST /inference/remote")
  })

  it("sends the bucket's task kind to the helper on the socket", async () => {
    gate = await startFakeGate([APPLE_BUCKET])
    helper = await startFakeHelper((request) =>
      request["op"] === "availability"
        ? { json: { ok: true, result: { available: true } } }
        : { json: { ok: true, result: { text: REMOTE_PLAN } } }
    )
    const local = await startLocalModel([
      UNUSABLE_ROUTE,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
      EIDO_ON_DEVICE_SOCKET: helper.socketPath,
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(helper.responds()).toHaveLength(1)
    expect(helper.responds()[0]).toMatchObject({ kind: "ask.plan" })
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(gate.seen).not.toContain("POST /inference/remote")
  })

  it("adds no plan step to a routed search: the router already wrote the plan on this Mac", async () => {
    gate = await startFakeGate([APPLE_BUCKET])
    helper = await startFakeHelper(() => ({
      json: { ok: true, result: { available: true, text: REMOTE_PLAN } },
    }))
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
      EIDO_ON_DEVICE_SOCKET: helper.socketPath,
    })

    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(helper.requests).toEqual([])
  })

  it("falls back to the local model when the helper's socket cannot be reached", async () => {
    gate = await startFakeGate([APPLE_BUCKET])
    const local = await startLocalModel([
      UNUSABLE_ROUTE,
      REMOTE_PLAN,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
      EIDO_ON_DEVICE_SOCKET: join(dir, "no-helper.sock"),
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
  })

  it.each([
    ["unset", undefined],
    ["an absolute path", "/run/eido/helper.sock"],
  ])("accepts %s", (_name, value) => {
    expect(onDeviceSocketPath({ EIDO_ON_DEVICE_SOCKET: value })).toBe(value)
  })

  it.each([
    ["a relative path", "helper.sock"],
    ["a dotted relative path", "./helper.sock"],
    ["an empty value", ""],
  ])("refuses to start with %s", (_name, value) => {
    const env = {
      EIDO_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_ON_DEVICE_SOCKET: value,
    }
    expect(() => dataPlaneConfig(env)).toThrow(
      "EIDO_ON_DEVICE_SOCKET must be an absolute path"
    )
  })

  it("is on the data plane's allowlist, so the re-run process keeps it", () => {
    expect(DATA_PLANE_ENV).toContain("EIDO_ON_DEVICE_SOCKET")
    expect(
      dataPlaneEnv({ EIDO_ON_DEVICE_SOCKET: "/run/eido/helper.sock" })
    ).toEqual({ EIDO_ON_DEVICE_SOCKET: "/run/eido/helper.sock" })
  })
})
