import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ACCESS_AREAS,
  CLOSED_RULES,
  MODEL_PARTIES,
  validateGateOutsideRequest,
} from "@eido/schemas"
import type {
  GateAccessInForce,
  GateAccessLine,
  GateAccessRules,
  GateInferenceCapabilities,
  GateOutsideReply,
  GateOutsideRequest,
} from "@eido/schemas"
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
import { layer, line } from "./access/access.test-support"
import { ROLE_COOKIE } from "./api/caller-role"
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

// Which model reads what, over the whole data plane (ADR 0012): every job on the inference queue
// runs on the models on this Mac. Only a question the owner typed can reach an AI outside eido, by
// POST /inference/outside, and only where the access rules open something to it. The gate here has
// a key and a model for every provider, so nothing but core's own rules keeps it unasked.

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

const OUTSIDE = "POST /inference/outside"

type FakeGate = {
  socketPath: string
  /** Request lines (`POST /inference/outside`) the gate received, in order. */
  seen: string[]
  /** What it was asked to send to a reader outside eido. */
  sent: GateOutsideRequest[]
  /** JSON bodies of the `POST /intents` requests, each of which it stores as waiting. */
  proposals: unknown[]
  /** Hands core a remote assistant's question and resolves with core's answer. */
  askAssistant: (
    question: string,
    layers: GateAccessRules[]
  ) => Promise<unknown>
  close: () => Promise<void>
}

const ASSISTANT_JOB = "00000000-0000-4000-8000-000000000001"
const PLAN = JSON.stringify({ terms: ["invoice"], wants: "find" })
/** The router's reply: a search route carrying its own plan (#1286). */
const ROUTE_SEARCH = JSON.stringify({
  route: "search",
  terms: ["invoice"],
  wants: "find",
})

/** Every provider can be asked: a key opens nothing. */
const READY: GateInferenceCapabilities = {
  providers: (["lumo", "anthropic", "openai", "gemini"] as const).map(
    (vendor) => ({ vendor, key: true, model: "model-a" })
  ),
  ended: [],
}

const ANSWERED_OUTSIDE: GateOutsideReply = {
  status: "answered",
  text: "It was paid, says another AI [M1].",
  model: "model-a",
  standIns: [],
}

/** Everything the owner has, for these readers, ahead of the Mac's own model. */
const openTo = (...parties: string[]): GateAccessRules =>
  layer(
    parties.flatMap((party): GateAccessLine[] =>
      ACCESS_AREAS.map((area) => ({
        ...line(`area:${area}`, 100, [], party),
        when: "first",
      }))
    )
  )
const WIDE_OPEN = openTo(...MODEL_PARTIES.map(({ id }) => id))

/**
 * A gate on a Unix socket with these rules in force. It answers for every reader it is asked to
 * send to, holds core's poll for a remote assistant's work until a test asks something, and 404s
 * the rest.
 */
async function startFakeGate(
  rules: GateAccessRules,
  outside: GateOutsideReply = ANSWERED_OUTSIDE,
  /** What an answer waits for. */
  held: () => Promise<void> = () => Promise.resolve()
): Promise<FakeGate> {
  const inForce: GateAccessInForce = { layers: [rules], terms: [] }
  const seen: string[] = []
  const sent: GateOutsideRequest[] = []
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
      if (line === "GET /access/rules") {
        response.end(JSON.stringify(inForce))
      } else if (line === "GET /inference/capabilities") {
        response.end(JSON.stringify(READY))
      } else if (line === OUTSIDE) {
        const checked = validateGateOutsideRequest(JSON.parse(body))
        if (!checked.ok) throw new Error("core sent an invalid request")
        sent.push(checked.value)
        void held().then(() => response.end(JSON.stringify(outside)))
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
    sent,
    proposals,
    askAssistant: async (question, layers) => {
      const held = await poll
      held.end(
        JSON.stringify({
          jobs: [
            {
              id: ASSISTANT_JOB,
              job: { kind: "ask", question, party: "claude", layers },
            },
          ],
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
async function askPlane(env: Record<string, string>, rest: object = {}) {
  const served = await servePlane(env)
  const answered = await served.ask(undefined, rest)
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
  const post = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {}
  ) => {
    // Signed in as the owner, unless the caller brings a cookie of its own.
    const send = headers["cookie"] === undefined ? ownerFetch : fetch
    const response = await send(`http://127.0.0.1:${String(api.port)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
    const answer: unknown = await response.json()
    return { status: response.status, answer }
  }
  return {
    close: () => api.close(),
    ask: (headers?: Record<string, string>, rest: object = {}) =>
      post("/ask", { question: QUESTION, ...rest }, headers),
    get: async (path: string): Promise<unknown> =>
      (await ownerFetch(`http://127.0.0.1:${String(api.port)}${path}`)).json(),
    speak: () => post("/voice/turn", { transcript: QUESTION }),
    /** A new conversation's id. */
    create: async (): Promise<string> => {
      const { answer } = await post("/conversations", {})
      const id: unknown =
        typeof answer === "object" && answer !== null
          ? Reflect.get(answer, "id")
          : undefined
      if (typeof id !== "string") throw new Error("no conversation was made")
      return id
    },
  }
}

/** The environment of a plane with this gate and main model. */
const envFor = (gate: FakeGate, main: { port: string }) => ({
  EIDO_GATE_SOCKET: gate.socketPath,
  EIDO_LLAMA_HOST: "127.0.0.1",
  EIDO_LLAMA_PORT: main.port,
})

const QUESTION = "When was the invoice paid?"

const ANSWERED = {
  status: "answered",
  answer: "The invoice was paid [M1].",
  citations: [{ tag: "M1", sourceRef: "gm-1" }],
}

describe("a question over the data plane", () => {
  it.each([
    ["has an answer", "The invoice was paid [M1]."],
    ["has none", "no match found"],
  ])(
    "stays on this Mac under closed rules when the Mac's model %s, though every provider has a key and a model",
    async (_name, reply) => {
      gate = await startFakeGate(CLOSED_RULES)
      const local = await startLocalModel([ROUTE_SEARCH, reply])
      model = local.model

      const { status, answer } = await askPlane(envFor(gate, local))

      expect(status).toBe(200)
      expect(answer).toMatchObject({ status: "answered", answer: reply })
      expect(answer).not.toHaveProperty("readBy")
      expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
      expect(gate.seen).toContain("GET /access/rules")
      expect(gate.seen).not.toContain(OUTSIDE)
    }
  )

  it("runs on the local model when the gate cannot be reached", async () => {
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

  it("runs on the local model when the gate refuses to tell the rules", async () => {
    const refusing = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
    })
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
      expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    } finally {
      await plane?.close()
      plane = undefined
      refusing.closeAllConnections()
      await new Promise<void>((resolve) => refusing.close(() => resolve()))
    }
  })

  // What the tests around it rest on: under these rules this gate is asked, and does answer.
  it("goes to the reader the rules put first when the owner typed it", async () => {
    gate = await startFakeGate(openTo("anthropic"))
    const local = await startLocalModel([ROUTE_SEARCH])
    model = local.model

    const { answer } = await askPlane(envFor(gate, local))

    expect(answer).toMatchObject({
      answer: "It was paid, says another AI [M1].",
      readBy: { party: "anthropic", model: "model-a", items: 1 },
    })
    expect(gate.sent).toMatchObject([
      { party: "anthropic", question: QUESTION, items: [{ area: "email" }] },
    ])
    expect(localSteps(local.model)).toEqual(["ask.route"])
  })

  // What the owner agreed to on their device goes with each question, beside the rules.
  it.each([
    [{ outside: [] }, 0],
    [{ outside: ["openai"] }, 0],
    [{ outside: ["openai", "anthropic"] }, 1],
    [{}, 1],
  ])(
    "invariant: asks no AI outside but those the question names: %j",
    async (agreed, calls) => {
      gate = await startFakeGate(openTo("anthropic"))
      const local = await startLocalModel([
        ROUTE_SEARCH,
        "The invoice was paid [M1].",
      ])
      model = local.model

      const { status } = await askPlane(envFor(gate, local), agreed)

      expect(status).toBe(200)
      expect(gate.sent).toHaveLength(calls)
    }
  )

  it("stays on this Mac when it was spoken, whatever the rules open", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([PLAN, "The invoice was paid [M1]."])
    model = local.model

    const served = await servePlane(envFor(gate, local))
    const { answer } = await served.speak()
    await served.close()

    expect(answer).toEqual({
      status: "answered",
      spoken: "The invoice was paid.",
    })
    expect(localSteps(local.model)).toEqual(["ask.plan", "ask.answer"])
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("invariant: a spoken question asks no outside AI", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([ROUTE_SEARCH, "no match found"])
    model = local.model

    const served = await servePlane(envFor(gate, local))
    const { answer } = await served.ask(undefined, { spoken: true })
    await served.close()

    expect(answer).toMatchObject({ answer: "no match found" })
    expect(answer).not.toHaveProperty("readBy")
    expect(answer).not.toHaveProperty("alsoAsked")
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("invariant: a question that says a memory asks no outside AI", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const served = await servePlane(envFor(gate, local))
    await plane?.memories?.save("I like tea", { origin: "list" })
    const { answer } = await served.ask(undefined, {
      question: `I like tea. ${QUESTION}`,
    })
    await served.close()

    expect(answer).toMatchObject(ANSWERED)
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("keeps in the conversation who was sent items and did not write the answer", async () => {
    gate = await startFakeGate(openTo("anthropic"), {
      ...ANSWERED_OUTSIDE,
      text: "Unsure.",
    })
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const served = await servePlane(envFor(gate, local))
    const { answer } = await served.ask()
    const stored = await served.get("/conversations/ask")
    await served.close()

    const alsoAsked = [{ party: "anthropic", model: "model-a", items: 1 }]
    expect(answer).toMatchObject({ ...ANSWERED, alsoAsked })
    expect(stored).toMatchObject({
      turns: [{ role: "user" }, { role: "assistant", alsoAsked }],
    })
  })

  it("answers the questions of one conversation in order, and another one's while the first waits", async () => {
    let release: () => void = () => undefined
    const first = new Promise<void>((resolve) => (release = resolve))
    let calls = 0
    gate = await startFakeGate(openTo("anthropic"), ANSWERED_OUTSIDE, () =>
      calls++ === 0 ? first : Promise.resolve()
    )
    // The first two questions are asked in one conversation, the third in another.
    const local = await startLocalModel([
      ROUTE_SEARCH,
      ROUTE_SEARCH,
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model
    const served = await servePlane(envFor(gate, local))
    const ended: string[] = []
    const asking = async (name: string, rest: object = {}) => {
      const { status } = await served.ask(undefined, rest)
      ended.push(`${name} ${String(status)}`)
    }
    const created = await served.create()
    const one = asking("first")
    const { sent } = gate
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const two = asking("second")
    await asking("other", { conversationId: created })
    expect(ended).toEqual(["other 200"])
    release()
    await Promise.all([one, two])
    const stored = await served.get("/conversations/ask")
    await served.close()

    expect(ended).toEqual(["other 200", "first 200", "second 200"])
    expect(stored).toMatchObject({
      turns: [
        { role: "user" },
        { role: "user" },
        // The second is a follow-up, so the Mac answers it itself.
        { role: "assistant", text: "It was paid, says another AI [M1]." },
        { role: "assistant", text: "The invoice was paid [M1]." },
      ],
    })
  })

  it("stays on this Mac when a caller other than the owner asks it, whatever the rules open", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model
    const web = generateKeyPairSync("ed25519")
    const claims = Buffer.from(
      JSON.stringify({
        sub: "auth0|assistant-1",
        role: "assistant",
        permissions: ["ask:query"],
        exp: Math.floor(Date.now() / 1000) + 600,
      })
    ).toString("base64url")
    const signature = sign(null, Buffer.from(claims), web.privateKey)

    const served = await servePlane({
      ...envFor(gate, local),
      EIDO_CORE_ROLE_PUBLIC_KEY: web.publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    })
    const { answer } = await served.ask({
      cookie: `${ROLE_COOKIE}=${claims}.${signature.toString("base64url")}`,
    })
    await served.close()

    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("stays on this Mac when a remote assistant asks it, whatever the rules open", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([PLAN, "The invoice was paid [M1]."])
    model = local.model

    const served = await servePlane(envFor(gate, local))
    const answer = await gate.askAssistant(QUESTION, [
      layer([line("area:email", 100), ...WIDE_OPEN.lines]),
    ])
    await served.close()

    expect(answer).toMatchObject({
      status: "answered",
      answer: expect.stringContaining("The invoice was paid") as string,
    })
    expect(gate.seen).not.toContain(OUTSIDE)
  })
})

describe("a change asked for in Ask", () => {
  const TODO = { kind: "things.add_todo", args: { title: "Water the plants" } }

  it.each([
    [{ spoken: true }, { spoken: true }],
    [{ spoken: false }, {}],
    [{}, {}],
  ])("with %j reaches the gate with %j", async (asked, marked) => {
    gate = await startFakeGate(CLOSED_RULES)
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
      gate = await startFakeGate(CLOSED_RULES)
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
      gate = await startFakeGate(CLOSED_RULES)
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

describe("work nobody asked for", () => {
  it("sums up a Proton mail thread on this Mac, whatever the rules open", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([
      JSON.stringify({
        lines: [
          { text: "A visit is planned.", cites: ["msg-1@example.invalid"] },
        ],
      }),
    ])
    model = local.model
    const env = {
      EIDO_DATA_DIR: join(dir, "data"),
      ...envFor(gate, local),
    }
    plane = runDataPlane(dataPlaneConfig(env), env)
    const { db } = plane
    db.prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
    ).run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
    const document = {
      sha256: "c".repeat(64),
      source: "proton-mail",
      sourceRef: "pm-1",
      mime: "message/rfc822",
      entityId: "entity-test",
      title: "Visit",
      body: "Shall we come on Tuesday?",
      occurredAt: "2030-01-04T00:00:00.000Z",
      headers: { messageId: "msg-1@example.invalid", threadId: "t" },
      addresses: [
        { role: "from" as const, address: "cleo.varn@example.invalid" },
        { role: "to" as const, address: "owner@example.invalid" },
      ],
    }
    ingestBatch(db, {
      connector: "proton-mail",
      stream: "INBOX",
      documents: [document],
      nextCursor: "c",
    })
    plane.scheduleIngestedDocuments([document])
    await vi.waitFor(
      () =>
        expect(db.prepare("SELECT count(*) AS n FROM digests").get()).toEqual({
          n: 1,
        }),
      { timeout: 20_000, interval: 50 }
    )
    expect(JSON.stringify(local.model.completions())).toContain(
      "Shall we come on Tuesday?"
    )
    // It does not so much as look at who could be asked.
    expect(gate.seen.filter((line) => line.includes("/inference/"))).toEqual([])
  }, 30_000)
})

describe("prepared replies", () => {
  it("are made unasked by the local model, whatever the rules open, and proposed to nobody", async () => {
    gate = await startFakeGate(WIDE_OPEN)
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
    expect(gate.seen.filter((line) => line.includes("/inference/"))).toEqual([])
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

  it("of a text conversation are made by the local model only, whatever the rules open, with no mail account", async () => {
    gate = await startFakeGate(WIDE_OPEN)
    const local = await startLocalModel([LADDER_REPLY])
    model = local.model
    await prepareTextReply({
      EIDO_GATE_SOCKET: gate.socketPath,
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: local.port,
    })
    expect(gate.seen.filter((line) => line.includes("/inference/"))).toEqual([])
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
    gate = await startFakeGate(CLOSED_RULES)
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
    gate = await startFakeGate(CLOSED_RULES)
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
    expect(gate.seen).not.toContain(OUTSIDE)
  }, 30_000)

  it("gets no prompt larger than its context: the main model answers instead", async () => {
    gate = await startFakeGate(CLOSED_RULES)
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
  const CLEARED: GateOutsideReply = {
    status: "cleared",
    system: "Answer from the items.",
    prompt: "[M1] an invoice for PERSON_QKXWZT",
    standIns: [{ label: "PERSON_QKXWZT", value: "Ada Quill" }],
  }

  const startAppleModel = (reply: string): Promise<FakeHelper> =>
    startFakeHelper((request) =>
      request["op"] === "availability"
        ? { json: { ok: true, result: { available: true } } }
        : { json: { ok: true, result: { text: reply } } }
    )

  const failures = (): string[] =>
    readFileSync(join(dir, "data", DATA_PLANE_LOG_FILE), "utf8")
      .split("\n")
      .filter((line) => line.includes("inference.apple_failed"))
      .map((line) => /"reason":"([^"]*)"/.exec(line)?.[1] ?? line)

  it("gives Apple's model the prompt the gate cleared, and no more, when the rules put it first", async () => {
    gate = await startFakeGate(openTo("apple"), CLEARED)
    helper = await startAppleModel("PERSON_QKXWZT was paid [M1].")
    const local = await startLocalModel([ROUTE_SEARCH])
    model = local.model

    const { answer } = await askPlane({
      ...envFor(gate, local),
      EIDO_ON_DEVICE_SOCKET: helper.socketPath,
    })

    expect(answer).toMatchObject({
      answer: "Ada Quill was paid [M1].",
      readBy: { party: "apple", items: 1 },
    })
    expect(gate.sent.map(({ party }) => party)).toEqual(["apple"])
    expect(helper.responds()).toMatchObject([
      {
        kind: "ask.answer",
        instructions: "Answer from the items.",
        prompt: "[M1] an invoice for PERSON_QKXWZT",
      },
    ])
    expect(localSteps(local.model)).toEqual(["ask.route"])
  })

  it("asks Apple's model nothing under closed rules", async () => {
    gate = await startFakeGate(CLOSED_RULES)
    helper = await startAppleModel("Paid [M1].")
    const local = await startLocalModel([ROUTE_SEARCH, "no match found"])
    model = local.model

    const { answer } = await askPlane({
      ...envFor(gate, local),
      EIDO_ON_DEVICE_SOCKET: helper.socketPath,
    })

    expect(answer).toMatchObject({ answer: "no match found" })
    expect(helper.requests).toEqual([])
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("leaves the question to the local model when no socket is set", async () => {
    gate = await startFakeGate(openTo("apple"), CLEARED)
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane(envFor(gate, local))

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(gate.seen).not.toContain(OUTSIDE)
  })

  it("leaves the question to the local model when the helper's socket cannot be reached", async () => {
    gate = await startFakeGate(openTo("apple"), CLEARED)
    const local = await startLocalModel([
      ROUTE_SEARCH,
      "The invoice was paid [M1].",
    ])
    model = local.model

    const { status, answer } = await askPlane({
      ...envFor(gate, local),
      EIDO_ON_DEVICE_SOCKET: join(dir, "no-helper.sock"),
    })

    expect(status).toBe(200)
    expect(answer).toMatchObject(ANSWERED)
    expect(localSteps(local.model)).toEqual(["ask.route", "ask.answer"])
    expect(failures()).toEqual(["helper_failed"])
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
