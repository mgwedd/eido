import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  validateGateAssistantChanges,
  validateGateAssistantLookFacts,
  CLOSED_RULES,
} from "@eido/schemas"
import type {
  GateAccessInForce,
  GateAssistantWorkPoll,
  GateMessagesSyncPage,
} from "@eido/schemas"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ownerFetch, serveSignedIn } from "./api/session.test-support"
import { layer, line, topicGroup } from "./access/access.test-support"
import type { UnaskedMail } from "./access/senders"
import {
  markSentComplete,
  recordSentMail,
  recordSentSenders,
} from "./connectors/mail/sent"
import { MIRA_CHAT, text } from "./connectors/messages/messages.test-support"
import { mail, sha } from "./context/context.test-support"
import { ingestBatch } from "./index/ingest"
import { startStubModelServer } from "./inference/stub-server"
import type { StubModelServer, StubReply } from "./inference/stub-server"
import { dataPlaneConfig, runDataPlane } from "./main"
import type { DataPlane } from "./main"

// The access rules through the whole data plane (ADR 0023): a poll on a real socket carries the
// rules, core prepares by them, and the gate's jobs and the owner's routes read what it made.

type Poll = Omit<GateAssistantWorkPoll, "jobs"> & {
  jobs?: GateAssistantWorkPoll["jobs"]
}

/** Rules that open every mail to a reader that has a key and a model. */
const EVERYTHING_OPEN: GateAccessInForce = {
  layers: [layer([line("area:email", 100, [], "anthropic")])],
  terms: [],
}

let dir: string
let plane: DataPlane | undefined
let model: StubModelServer | undefined
let small: StubModelServer | undefined
let gate: Awaited<ReturnType<typeof startGate>> | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-access-"))
})
afterEach(async () => {
  await plane?.close()
  await gate?.close()
  await model?.close()
  await small?.close()
  plane = undefined
  gate = undefined
  model = undefined
  small = undefined
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** A gate that answers a work poll when the test gives it one, and keeps core's answers. */
async function startGate(
  texts?: () => GateMessagesSyncPage,
  rules: () => GateAccessInForce = () => EVERYTHING_OPEN
) {
  const answers = new Map<string, unknown>()
  const seen: string[] = []
  const sent: unknown[] = []
  let waiting: ServerResponse | undefined
  const server: Server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => (body += chunk))
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0] ?? ""
      seen.push(`${request.method ?? ""} ${path}`)
      response.setHeader("content-type", "application/json")
      if (path === "/assistant/work") {
        waiting = response
        return
      }
      if (path.startsWith("/assistant/work/")) {
        answers.set(path.slice("/assistant/work/".length), JSON.parse(body))
        response.end("{}")
        return
      }
      if (path === "/messages/sync" && texts !== undefined) {
        response.end(JSON.stringify(texts()))
        return
      }
      if (path === "/connector-health" && texts !== undefined) {
        response.end(
          JSON.stringify({
            connectors: [
              { name: "messages", health: "healthy", consecutiveFailures: 0 },
            ],
          })
        )
        return
      }
      if (path === "/access/rules") {
        response.end(JSON.stringify(rules()))
        return
      }
      if (path === "/inference/outside") {
        sent.push(JSON.parse(body))
        response.end(
          JSON.stringify({
            status: "answered",
            text: "At noon [M1].",
            model: "model-a",
            standIns: [],
          })
        )
        return
      }
      if (path === "/inference/capabilities") {
        response.end(
          JSON.stringify({
            providers: [{ vendor: "anthropic", key: true, model: "model-a" }],
            ended: [],
          })
        )
        return
      }
      response.writeHead(404)
      response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
    })
  })
  const socketPath = join(dir, "gate.sock")
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    seen,
    sent,
    async poll({ jobs = [], ...rest }: Poll): Promise<void> {
      await vi.waitFor(() => expect(waiting).toBeDefined(), 10_000)
      const response = waiting
      waiting = undefined
      response?.end(JSON.stringify({ jobs, ...rest }))
    },
    answer: (id: string) =>
      vi.waitFor(() => {
        expect(answers.has(id)).toBe(true)
        return answers.get(id)
      }, 10_000),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

const jobId = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

/** What llama-server sends for a judgement: each token with its probability. */
function judged(words: Record<string, ["yes" | "no", number]>): StubReply {
  const probabilities = Object.entries(words).flatMap(([key, [word, p]], i) => [
    { token: `${i === 0 ? "{" : ","}"${key}":"`, probability: 1 },
    { token: word, probability: p },
    { token: '"', probability: 1 },
  ])
  probabilities.push({ token: "}", probability: 1 })
  return {
    deltas: [probabilities.map(({ token }) => token).join("")],
    probabilities,
  }
}
const summary = (text: string): StubReply => ({
  deltas: [JSON.stringify({ summary: text })],
})

async function start(
  replies: StubReply[],
  ...answers: Parameters<typeof startGate>
) {
  const [texts] = answers
  gate = await startGate(...answers)
  model = await startStubModelServer({ contextTokens: 8192, replies })
  // What a reader outside the Mac may get is always written by the main model.
  small = await startStubModelServer({ contextTokens: 8192, replies })
  const env = {
    EIDO_DATA_DIR: join(dir, "data"),
    EIDO_CORE_PORT: "0",
    EIDO_GATE_SOCKET: gate.socketPath,
    EIDO_LLAMA_HOST: "127.0.0.1",
    EIDO_LLAMA_PORT: new URL(model.url).port,
    EIDO_LLAMA_SMALL_PORT: new URL(small.url).port,
    // On a Mac the parser would first prepare its folder with tools only a Mac has.
    ...(texts === undefined
      ? {}
      : { EIDO_PARSER_SOCKET: join(dir, "parser.sock") }),
  }
  const config = dataPlaneConfig(env)
  plane = runDataPlane(config, env)
  plane.db
    .prepare(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES ('e', 'personal', 'Test', 'ME', '2030-01-01T00:00:00.000Z')"
    )
    .run()
  return { gate, model, plane, config }
}

const letter = (id: string, body: string) => ({
  ...mail({ id, date: new Date().toISOString(), subject: "Plot", body }),
  entityId: "e",
})
const store = (
  db: DataPlane["db"],
  ...documents: ReturnType<typeof letter>[]
) =>
  ingestBatch(db, {
    connector: "gmail",
    stream: "INBOX",
    documents,
    nextCursor: "c",
  })

const access = {
  layers: [
    layer(
      [
        line("area:email", 45, ["sensitive"]),
        line("group:garden", 60, ["sensitive"]),
      ],
      [topicGroup("garden", "Garden", ["email"])]
    ),
  ],
  terms: [{ subject: "health", words: ["biopsy"] }],
}
const BODY = "The inspection of the plot is booked for Tuesday."

it("prepares by the rules a poll carries, then answers look and look_texts from that", async () => {
  const run = await start([
    // Sensitive subjects first, then the owner's topic.
    judged({
      a: ["no", 1],
      t1: ["no", 0.98],
      t2: ["yes", 0.92],
      z: ["yes", 1],
    }),
    summary("A plot inspection is booked."),
  ])
  store(run.plane.db, letter("a", BODY))
  await run.gate.poll({ access })
  await vi.waitFor(
    () =>
      expect(
        run.plane.db.prepare("SELECT text FROM access_summaries").all()
      ).toEqual([{ text: "A plot inspection is booked." }]),
    10_000
  )
  await run.gate.poll({
    jobs: [
      {
        id: jobId(1),
        job: {
          kind: "look",
          area: "email",
          days: 7,
          limit: 5,
          party: "claude",
          layers: access.layers,
        },
      },
    ],
  })
  const looked = (await run.gate.answer(jobId(1))) as {
    items: { version: string }[]
  }
  const version = looked.items[0]?.version ?? ""
  expect(looked).toMatchObject({
    items: [
      {
        id: sha("a"),
        matches: { topics: [{ group: "garden", sure: 92 }], unjudged: [] },
        sensitive: false,
      },
    ],
  })
  await run.gate.poll({
    jobs: [
      {
        id: jobId(2),
        job: {
          kind: "look_texts",
          items: [
            {
              id: sha("a"),
              version,
              part: "summary",
              cap: 80,
              hide: ["sensitive"],
            },
          ],
        },
      },
    ],
  })
  expect(await run.gate.answer(jobId(2))).toMatchObject({
    items: [{ about: "Plot", summary: "A plot inspection is booked." }],
  })
  // Texts are closed, and a mail names nobody to text.
  await run.gate.poll({
    jobs: [
      {
        id: jobId(5),
        job: {
          kind: "text_target",
          item: sha("a"),
          party: "claude",
          layers: access.layers,
        },
      },
    ],
  })
  expect(await run.gate.answer(jobId(5))).toEqual({})
  expect(run.model.completions()).toHaveLength(2)
  expect(small?.completions()).toEqual([])
  // The rules let another AI read all of it, and still none was asked to judge or sum it up.
  expect(run.gate.seen).not.toContain("POST /inference/outside")
}, 30_000)

it("answers changes from its own list, their texts, and how far the sources are", async () => {
  const run = await start([])
  const rules = { layers: [layer([line("area:email", 100)])], terms: [] }
  let id = 0
  const ask = async (job: GateAssistantWorkPoll["jobs"][number]["job"]) => {
    id += 1
    await run.gate.poll({ jobs: [{ id: jobId(id), job }], access: rules })
    return run.gate.answer(jobId(id))
  }
  const changes = async (from: { feed?: string; after?: number } = {}) => {
    const { after, ...feed } = from
    const answer = validateGateAssistantChanges(
      await ask({
        kind: "changes",
        ...feed,
        areas: [{ area: "email", ...(after === undefined ? {} : { after }) }],
        days: 30,
        limit: 10,
        party: "claude",
        layers: [CLOSED_RULES],
      })
    )
    if (!answer.ok) throw new Error(answer.errors.join("; "))
    const [email] = answer.value.areas
    if (email === undefined) throw new Error("no answer for email")
    return { feed: answer.value.feed, ...email }
  }
  const start0 = await changes()
  expect(start0.items).toEqual([])
  store(run.plane.db, letter("a", BODY))
  const first = await changes({ feed: start0.feed, after: start0.upTo })
  expect(first.items.map((item) => item.id)).toEqual([sha("a")])
  expect(
    await ask({
      kind: "look_texts",
      items: [
        {
          id: sha("a"),
          version: first.items[0]?.fact?.version ?? "",
          part: "every",
          cap: 0,
          hide: [],
        },
      ],
    })
  ).toMatchObject({ items: [{ id: sha("a"), text: BODY }] })
  const second = await changes({ feed: first.feed, after: first.upTo })
  expect(second.items).toEqual([])
  // This gate has no connector, so no source of core's was ever read.
  expect(await ask({ kind: "sources" })).toEqual({ sources: [] })
  run.plane.db.exec(
    "INSERT INTO sync_runs (connector, started_at) VALUES ('things', '2030-01-01T00:00:00.000Z')"
  )
  expect(await ask({ kind: "sources" })).toEqual({
    sources: [{ connector: "things", areas: ["todos"], syncing: true }],
  })
}, 30_000)

it("counts a mail in the sent folder as the owner's only once the gate says it is", async () => {
  const run = await start([])
  const eve = letter("in", "Hello again.")
  const sentMail = {
    ...letter("out", "Hello."),
    addresses: [
      { role: "from" as const, address: "owner@example.invalid" },
      { role: "to" as const, address: "ada.quill@example.invalid" },
    ],
    mailFacts: { listUnsubscribe: false },
  }
  store(run.plane.db, { ...eve, mailFacts: { listUnsubscribe: false } })
  store(run.plane.db, sentMail)
  recordSentMail(run.plane.db, [sha("out")])
  recordSentSenders(run.plane.db, "gmail", [sentMail])
  markSentComplete(run.plane.db, "gmail")
  let id = 4
  const kinds = async (unasked?: UnaskedMail) => {
    id += 1
    const rules = { layers: [layer([line("area:email", 15)])], terms: [] }
    await run.gate.poll({
      jobs: [
        {
          id: jobId(id),
          job: {
            kind: "look",
            area: "email",
            days: 7,
            limit: 5,
            party: "claude",
            layers: access.layers,
          },
        },
      ],
      access: { ...rules, ...(unasked === undefined ? {} : { unasked }) },
    })
    const answer = await run.gate.answer(jobId(id))
    const checked = validateGateAssistantLookFacts(answer)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    const item = checked.value.items.find((one) => one.id === sha("in"))
    expect(item).toBeDefined()
    return item?.senderKinds
  }
  const asOf = "9999-12-31T00:00:00.000Z"
  expect(await kinds()).toBeUndefined()
  expect(await kinds({ asOf, mails: [] })).toContain("written")
  const at = new Date().toISOString()
  expect(await kinds({ asOf, mails: [{ at, ref: "out" }] })).toEqual(["new"])
}, 30_000)

it("answers an ask only from what the job's rules open", async () => {
  const run = await start([
    { deltas: [JSON.stringify({ terms: ["inspection"], wants: "find" })] },
    { deltas: ["It is booked."] },
  ])
  store(run.plane.db, letter("a", BODY))
  const ask = (id: string, party: string) => ({
    id,
    job: {
      kind: "ask" as const,
      question: "Is the inspection booked?",
      party,
      layers: [layer([line("area:email", 100)])],
    },
  })
  await run.gate.poll({ jobs: [ask(jobId(3), "someone")] })
  expect(await run.gate.answer(jobId(3))).toEqual({
    status: "no_match",
    answer: "",
    used: [],
  })
  expect(run.model.completions()).toHaveLength(0)
  await run.gate.poll({ jobs: [ask(jobId(4), "claude")] })
  expect(await run.gate.answer(jobId(4))).toMatchObject({
    status: "answered",
    answer: "It is booked.",
    used: [{ area: "email", id: sha("a") }],
  })
}, 30_000)

it("serves the test bench and the password notice, and logs neither text", async () => {
  const run = await start([
    judged({ a: ["no", 1], t1: ["no", 0.98], z: ["yes", 1] }),
    summary("A plot inspection is booked."),
  ])
  store(run.plane.db, letter("p", "The wifi password is Maple7Lantern."))
  run.plane.scheduleReplyObligations()
  const api = await serveSignedIn(run.plane, run.config.api)
  const url = `http://127.0.0.1:${String(api.port)}`
  try {
    await vi.waitFor(async () => {
      const notice: unknown = await (
        await ownerFetch(`${url}/password-notice`)
      ).json()
      expect(notice).toMatchObject({
        count: 1,
        items: [{ documentId: sha("p") }],
      })
    }, 10_000)
    const tried = await ownerFetch(`${url}/access/try`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        area: "email",
        text: BODY,
        party: "claude",
        rules: layer([line("area:email", 45)]),
      }),
    })
    expect(tried.status).toBe(200)
    expect(await tried.json()).toMatchObject({
      see: 45,
      gets: "view",
      text: [{ text: "A plot inspection is booked." }],
      summarized: true,
    })
  } finally {
    await api.close()
  }
  const log = readFileSync(run.config.logPath, "utf8")
  expect(log).toContain("/access/try")
  expect(log).not.toMatch(/Maple7Lantern|inspection/)
}, 30_000)

it("invariant: gives no text until a sync ran under the choice the gate says is in force", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
  const [before, after] = ["a", "b"].map((letter) => letter.repeat(64))
  let choice = before ?? ""
  const run = await start([], () => ({
    choice,
    conversations: [MIRA_CHAT],
    messages: [text("m1", new Date().toISOString(), "Lunch at noon?")],
    nextCursor: { rowid: 1, changedAt: "0" },
    more: false,
  }))
  const syncs = () =>
    run.gate.seen.filter((path) => path === "POST /messages/sync").length
  await vi.waitFor(() => expect(syncs()).toBeGreaterThan(0), 10_000)
  let id = 10
  const found = async (messages?: string) => {
    id += 1
    await run.gate.poll({
      jobs: [
        {
          id: jobId(id),
          job: {
            kind: "look",
            area: "texts",
            days: 7,
            limit: 5,
            party: "claude",
            layers: [layer([line("area:texts", 15)])],
          },
        },
      ],
      access: {
        layers: [layer([line("area:texts", 15)])],
        terms: [],
        ...(messages === undefined ? {} : { messages }),
      },
    })
    const checked = validateGateAssistantLookFacts(
      await run.gate.answer(jobId(id))
    )
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value.items.length
  }
  await vi.waitFor(
    () =>
      expect(
        run.plane.db.prepare("SELECT 1 FROM message_facts").all()
      ).toHaveLength(1),
    10_000
  )
  expect(await found()).toBe(0)
  await vi.waitFor(async () => expect(await found(before)).toBe(1), 10_000)
  // The owner changed what is open. What is stored may be closed now, so none of it is given, and
  // core syncs at once and not at its next tick.
  const ran = syncs()
  choice = after ?? ""
  expect(await found(after)).toBe(0)
  await vi.waitFor(() => expect(syncs()).toBeGreaterThan(ran), 10_000)
  await vi.waitFor(async () => expect(await found(after)).toBe(1), 10_000)
}, 30_000)

it("invariant: sends an outside AI no text until a sync ran under the choice in force", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
  const [before, after] = ["a", "b"].map((letter) => letter.repeat(64))
  let choice = before ?? ""
  const run = await start(
    [
      JSON.stringify({ route: "search", terms: ["lunch"], wants: "find" }),
      "No match found.",
    ].map((reply) => ({ deltas: [reply] })),
    () => ({
      choice: before ?? "",
      conversations: [MIRA_CHAT],
      messages: [text("m1", new Date().toISOString(), "Lunch at noon?")],
      nextCursor: { rowid: 1, changedAt: "0" },
      more: false,
    }),
    // The assistant is off here, so only the rules say which choice counts.
    () => ({
      layers: [layer([line("area:texts", 100, [], "anthropic")])],
      terms: [],
      messages: choice,
    })
  )
  const api = await serveSignedIn(run.plane, run.config.api)
  const ask = async () => {
    const response = await ownerFetch(
      `http://127.0.0.1:${String(api.port)}/ask`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "When is lunch?" }),
      }
    )
    expect(response.status).toBe(200)
  }
  try {
    await vi.waitFor(async () => {
      await ask()
      expect(run.gate.sent.length).toBeGreaterThan(0)
    }, 20_000)
    expect(run.gate.sent.at(-1)).toMatchObject({
      messages: before,
      items: [{ area: "texts" }],
    })
    // The owner changed what is open, and core has not read it again.
    const sent = run.gate.sent.length
    choice = after ?? ""
    await ask()
    expect(run.gate.sent).toHaveLength(sent)
  } finally {
    await api.close()
  }
}, 30_000)
