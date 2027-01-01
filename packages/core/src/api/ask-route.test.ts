import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { validateCoreApiAskReaders } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ask } from "../ask/ask"
import type { Scripted } from "../ask/ask.test-support"
import {
  answerReply,
  ingestMatching,
  planReply,
  scripted,
} from "../ask/ask.test-support"
import type { AskResult } from "../ask/types"
import {
  createConversationStore,
  openConversationIndex,
} from "../conversation/index"
import {
  CONVERSATION_COLLECTION_SQL,
  CONVERSATION_LEFT_OUT_SQL,
  CONVERSATION_TURN_READERS_SQL,
  CONVERSATION_TURN_ROUTE_SQL,
  CONVERSATION_SCHEMA_SQL,
} from "../conversation/schema"
import { createCollection, updateCollection } from "../collections/collections"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createAdmission } from "./caller-role"
import type { Admission, SessionState } from "./caller-role"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import { OWNER_COOKIE, RUNNING } from "./session.test-support"

const RESULT: AskResult = {
  status: "no_match",
  answer: 'No match found for "x" in 0 indexed messages.',
  citations: [],
  coverage: {
    searched: 0,
    matched: 0,
    readInFull: 0,
    label: "read 0 of 0 matching messages in full",
  },
  facts: { matchCount: 0 },
  figures: [
    { key: "matched", value: 0, location: "/coverage/matched" },
    { key: "searched", value: 0, location: "/coverage/searched" },
    { key: "readInFull", value: 0, location: "/coverage/readInFull" },
  ],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
}

let db: DatabaseSync
let asked: string[]
let handle: ApiHandler

beforeEach(() => {
  db = openIndex(":memory:")
  asked = []
  handle = createApiHandler({
    profile: createProfileStore(db, { audit: () => Promise.resolve() }),
    allowedHosts: ["core.test"],
    ask: (question) => {
      asked.push(question)
      return Promise.resolve(RESULT)
    },
  })
})

function post(body: unknown, h: ApiHandler = handle): Promise<Response> {
  return h(
    new Request("http://core.test/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

/** Lets every request in as `role`, on a session that does not end. */
const letsIn = (role: "owner" | "assistant"): Admission => {
  return () => Promise.resolve({ role, ended: () => Promise.resolve(null) })
}

describe("POST /ask", () => {
  test.each([
    ["a missing question", {}],
    ["an empty question", { question: "" }],
    ["a blank question", { question: "   " }],
    ["a non-string question", { question: 42 }],
    ["a non-object body", ["question"]],
    ["an over-long question", { question: "é".repeat(2001) }],
  ])("returns field-level 422 for %s, without calling ask", async (_, body) => {
    const response = await post(body)
    expect(response.status).toBe(422)
    const json: unknown = await response.json()
    expect(json).toMatchObject({ error: { code: "invalid" } })
    expect(json).toHaveProperty("error.fields")
    expect(asked).toEqual([])
  })

  test("accepts a question of exactly 2,000 characters", async () => {
    const response = await post({ question: "é".repeat(2000) })
    expect(response.status).toBe(200)
    expect(asked).toEqual(["é".repeat(2000)])
  })

  test("returns the result JSON for a valid question, trimmed", async () => {
    const response = await post({ question: "  When was the invoice paid? " })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(await response.json()).toEqual(RESULT)
    expect(asked).toEqual(["When was the invoice paid?"])
  })

  test("reports an unknown request field by name", async () => {
    const response = await post({ question: "anything?", secret: "ignored" })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid",
        fields: [{ field: "secret", message: "unknown key" }],
      },
    })
  })

  test("passes the caller's role to the pipeline, and the owner when no role check is configured", async () => {
    const roles: string[] = []
    const withRole = (role?: "owner" | "assistant") =>
      createApiHandler({
        profile: createProfileStore(db, { audit: () => Promise.resolve() }),
        allowedHosts: ["core.test"],
        ...(role === undefined ? {} : { admit: letsIn(role) }),
        ask: (_question, caller) => {
          roles.push(caller.role)
          return Promise.resolve(RESULT)
        },
      })
    await post({ question: "Which tools are on?" }, withRole("assistant"))
    await post({ question: "Which tools are on?" }, withRole())
    expect(roles).toEqual(["assistant", "owner"])
  })

  test.each([undefined, "text/event-stream"])(
    "says that a question was typed only when the request does (accept %s)",
    async (accept) => {
      const typed: unknown[] = []
      const h = createApiHandler({
        profile: createProfileStore(db, { audit: () => Promise.resolve() }),
        allowedHosts: ["core.test"],
        ask: (_question, caller) => {
          typed.push(caller.typed)
          return Promise.resolve(RESULT)
        },
      })
      const send = async (body: unknown) => {
        const response = await h(
          new Request("http://core.test/ask", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(accept === undefined ? {} : { accept }),
            },
            body: JSON.stringify(body),
          })
        )
        await response.text()
        return response.status
      }
      expect(await send({ question: "I like tea", typed: true })).toBe(200)
      expect(await send({ question: "I like tea" })).toBe(200)
      expect(await send({ question: "I like tea", typed: false })).toBe(422)
      expect(typed).toEqual([true, undefined])
    }
  )

  test("passes the conversation to the pipeline, the default thread when none is named, and 404s an unknown one", async () => {
    db.exec(CONVERSATION_SCHEMA_SQL)
    db.exec(CONVERSATION_COLLECTION_SQL)
    db.exec(CONVERSATION_TURN_ROUTE_SQL)
    db.exec(CONVERSATION_LEFT_OUT_SQL)
    db.exec(CONVERSATION_TURN_READERS_SQL)
    const conversations = createConversationStore({
      db,
      index: openConversationIndex(":memory:"),
    })
    const thread = await conversations.createConversation({ title: "Taxes" })
    const seen: string[] = []
    const h = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      conversations,
      ask: (_question, caller) => {
        seen.push(caller.conversationId)
        return Promise.resolve(RESULT)
      },
    })
    await post({ question: "Paid?" }, h)
    await post({ question: "Paid?", conversationId: thread.id }, h)
    const unknown = await post({ question: "Paid?", conversationId: "gone" }, h)
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({
      error: { code: "not_found", message: "no such conversation" },
    })
    expect(seen).toEqual(["ask", thread.id])
  })

  test("says whether the question was spoken, as JSON and as a stream", async () => {
    const seen: boolean[] = []
    const h = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ask: (_question, { spoken }) => {
        seen.push(spoken)
        return Promise.resolve(RESULT)
      },
    })
    await post({ question: "Paid?" }, h)
    await post({ question: "Paid?", spoken: true }, h)
    const streamed = await h(
      new Request("http://core.test/ask", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ question: "Paid?", spoken: true }),
      })
    )
    await streamed.text()
    expect(seen).toEqual([false, true, true])
  })

  describe("a thread whose collection is archived", () => {
    async function archivedThread() {
      db.exec(CONVERSATION_SCHEMA_SQL)
      db.exec(CONVERSATION_COLLECTION_SQL)
      db.exec(CONVERSATION_TURN_ROUTE_SQL)
      db.exec(CONVERSATION_LEFT_OUT_SQL)
      db.exec(CONVERSATION_TURN_READERS_SQL)
      const conversations = createConversationStore({
        db,
        index: openConversationIndex(":memory:"),
      })
      const created = await createCollection({ db }, "Taxes")
      if (!created.ok) throw new Error(created.reason)
      const taxes = created.collection
      const bound = await conversations.createConversation({
        collectionId: taxes.id,
      })
      const unbound = await conversations.createConversation({})
      const seen: string[] = []
      const h = createApiHandler({
        profile: createProfileStore(db, { audit: () => Promise.resolve() }),
        allowedHosts: ["core.test"],
        conversations,
        collections: { db },
        ask: (_question, caller) => {
          seen.push(caller.conversationId)
          return Promise.resolve(RESULT)
        },
      })
      return { taxes, bound, unbound, seen, h }
    }

    const REFUSAL = {
      error: {
        code: "invalid_transition",
        message: "the collection is archived",
      },
    }

    test("is refused with 409 and never reaches the pipeline, as JSON and as a stream", async () => {
      const { taxes, bound, seen, h } = await archivedThread()
      await updateCollection({ db }, taxes.id, { archived: true })
      const plain = await post(
        { question: "Paid?", conversationId: bound.id },
        h
      )
      expect(plain.status).toBe(409)
      expect(await plain.json()).toEqual(REFUSAL)
      const streamed = await postStream(
        { question: "Paid?", conversationId: bound.id },
        h
      )
      expect(streamed.status).toBe(409)
      expect(streamed.headers.get("content-type")).toBe("application/json")
      expect(await streamed.json()).toEqual(REFUSAL)
      expect(seen).toEqual([])
    })

    test("answers again once the collection is restored, and a thread with no collection is never refused", async () => {
      const { taxes, bound, unbound, seen, h } = await archivedThread()
      await updateCollection({ db }, taxes.id, { archived: true })
      expect(
        (await post({ question: "Paid?", conversationId: unbound.id }, h))
          .status
      ).toBe(200)
      await updateCollection({ db }, taxes.id, { archived: false })
      expect(
        (await post({ question: "Paid?", conversationId: bound.id }, h)).status
      ).toBe(200)
      expect(seen).toEqual([unbound.id, bound.id])
    })
  })

  test("answers only POST", async () => {
    const response = await handle(
      new Request("http://core.test/ask", { method: "GET" })
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
  })

  test("is not served when no ask pipeline is configured", async () => {
    const bare = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
    })
    const response = await post({ question: "anything?" }, bare)
    expect(response.status).toBe(404)
  })

  test("a pipeline failure is a generic 503 that does not repeat the cause", async () => {
    const failing = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ask: () => Promise.reject(new Error("model at /var/eido/models failed")),
    })
    const response = await post({ question: "anything?" }, failing)
    expect(response.status).toBe(503)
    const text = await response.text()
    expect(text).toBe(
      JSON.stringify({
        error: { code: "busy", message: "ask is temporarily unavailable" },
      })
    )
    expect(text).not.toContain("/var/eido")
  })
})

describe("POST /ask over the real pipeline", () => {
  let dir: string
  let model: Scripted | undefined

  afterEach(async () => {
    await model?.server.close()
    model = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  test("the body carries the answer and no file paths or server addresses", async () => {
    dir = mkdtempSync(join(tmpdir(), "eido-ask-"))
    const dbPath = join(dir, "eido-data.db")
    const fileDb = openIndex(dbPath)
    ingestMatching(fileDb, 2, "invoice")
    model = await scripted([
      planReply({ terms: ["invoice"], wants: "find" }),
      answerReply("Paid [M1]."),
    ])
    const queue = model.queue
    const h = createApiHandler({
      profile: createProfileStore(fileDb, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ask: (question) =>
        ask(question, {
          db: fileDb,
          queue,
          budgetTokens: 3000,
          timezone: "Etc/UTC",
        }),
    })
    const response = await post({ question: "When was the invoice paid?" }, h)
    expect(response.status).toBe(200)
    const text = await response.text()
    const result = JSON.parse(text) as AskResult
    expect(result.status).toBe("answered")
    expect(result.answer).toBe("Paid [M1].")
    expect(result.coverage.label).toBe("read 2 of 2 matching messages in full")
    expect(text).not.toContain(dir)
    expect(text).not.toContain(model.server.url)
    expect(text).not.toContain("127.0.0.1")
    fileDb.close()
  })
})

interface SseEvent {
  event: string
  data: unknown
}

/** The events of a finished event stream, each with its JSON data. */
function parseEvents(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .filter((block) => block !== "")
    .map((block) => {
      const lines = block.split("\n")
      const event = lines.find((line) => line.startsWith("event: "))
      const data = lines.find((line) => line.startsWith("data: "))
      return {
        event: event?.slice("event: ".length) ?? "",
        data: JSON.parse(data?.slice("data: ".length) ?? "null") as unknown,
      }
    })
}

function postStream(
  body: unknown,
  h: ApiHandler,
  headers: Record<string, string> = {}
): Promise<Response> {
  return h(
    new Request("http://core.test/ask", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  )
}

describe("POST /ask as an event stream", () => {
  function handlerWith(
    ask: NonNullable<Parameters<typeof createApiHandler>[0]["ask"]>
  ) {
    return createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ask,
    })
  }

  test("sends the provisional text as delta events, then the checked answer as the final event", async () => {
    const h = handlerWith((_question, caller) => {
      caller.onText?.("Paid ")
      caller.onText?.("on 3 May.")
      return Promise.resolve(RESULT)
    })
    const response = await postStream({ question: "When?" }, h)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    expect(response.headers.get("cache-control")).toBe("no-store")
    const events = parseEvents(await response.text())
    expect(events).toEqual([
      { event: "delta", data: { text: "Paid " } },
      { event: "delta", data: { text: "on 3 May." } },
      { event: "final", data: RESULT },
    ])
  })

  test("the final event is the same body the JSON route sends", async () => {
    const h = handlerWith(() => Promise.resolve(RESULT))
    const streamed = parseEvents(
      await (await postStream({ question: "When?" }, h)).text()
    )
    const plain: unknown = await (await post({ question: "When?" }, h)).json()
    expect(streamed).toEqual([{ event: "final", data: plain }])
  })

  test("a failure partway ends the stream with a generic error event that drops the cause", async () => {
    const h = handlerWith((_question, caller) => {
      caller.onText?.("Paid ")
      return Promise.reject(new Error("model at /var/eido/models failed"))
    })
    const response = await postStream({ question: "When?" }, h)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(parseEvents(text)).toEqual([
      { event: "delta", data: { text: "Paid " } },
      {
        event: "error",
        data: {
          error: { code: "busy", message: "ask is temporarily unavailable" },
        },
      },
    ])
    expect(text).not.toContain("/var/eido")
  })

  test("invariant: nothing more of an answer is sent once the session has ended", async () => {
    let live = true
    const h = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      admit: () =>
        Promise.resolve({
          role: "owner",
          ended: () =>
            Promise.resolve(
              live ? null : Response.json({ error: "over" }, { status: 401 })
            ),
        }),
      ask: async (_question, caller) => {
        caller.onText?.("Paid ")
        await heard
        live = false
        caller.onText?.("on 3 May.")
        return RESULT
      },
    })
    let hear = () => {}
    const heard = new Promise<void>((resolve) => (hear = resolve))
    const response = await postStream({ question: "When?" }, h)
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error("no stream")
    const text = new TextDecoder()
    let got = text.decode((await reader.read()).value)
    hear()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += text.decode(value)
    }
    expect(parseEvents(got)).toEqual([
      { event: "delta", data: { text: "Paid " } },
      { event: "error", data: { error: "over" } },
    ])

    // The same for an answer that is sent whole.
    live = true
    const whole = await post({ question: "When?" }, h)
    expect(whole.status).toBe(401)
    expect(await whole.json()).toEqual({ error: "over" })
  })

  test("invariant: an answer is held while the gate does not answer, and is whole once it does", async () => {
    let silent = 0
    let state: SessionState = "runs"
    const h = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      admit: createAdmission({
        sessions: {
          ...RUNNING,
          check: () => {
            if (silent === 0) return Promise.resolve(state)
            silent -= 1
            return Promise.resolve("unknown")
          },
        },
      }),
      ask: (_question, caller) => {
        silent = 2
        caller.onText?.("Paid ")
        caller.onText?.("on 3 May.")
        return Promise.resolve(RESULT)
      },
    })
    const ask = (accept: string) =>
      h(
        new Request("http://core.test/ask", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: OWNER_COOKIE,
            accept,
          },
          body: JSON.stringify({ question: "When?" }),
        })
      )
    expect(await (await ask("application/json")).json()).toEqual(RESULT)
    const streamed = parseEvents(await (await ask("text/event-stream")).text())
    expect(streamed.map(({ event }) => event)).toEqual([
      "delta",
      "delta",
      "final",
    ])
    state = "ended"
    expect((await ask("application/json")).status).toBe(401)
  })

  test("input that is refused before the stream starts is the ordinary JSON error", async () => {
    const h = handlerWith(() => {
      throw new Error("must not be asked")
    })
    const response = await postStream({ question: "   " }, h)
    expect(response.status).toBe(422)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(await response.json()).toMatchObject({ error: { code: "invalid" } })
  })

  test("passes the caller's role, and asks for no streaming without the Accept header", async () => {
    const seen: { role: string; streams: boolean }[] = []
    const h = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      admit: letsIn("assistant"),
      ask: (_question, caller) => {
        seen.push({ role: caller.role, streams: caller.onText !== undefined })
        return Promise.resolve(RESULT)
      },
    })
    await postStream({ question: "When?" }, h)
    await post({ question: "When?" }, h)
    expect(seen).toEqual([
      { role: "assistant", streams: true },
      { role: "assistant", streams: false },
    ])
  })

  test("a caller that goes away mid-stream does not break the pipeline when it finishes", async () => {
    let finish: () => void = () => undefined
    let announced: () => void = () => undefined
    const started = new Promise<void>((resolve) => (announced = resolve))
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const h = handlerWith(async (_question, caller) => {
      caller.onText?.("Paid ")
      announced()
      await finished
      caller.onText?.("late")
      return RESULT
    })
    const response = await postStream({ question: "When?" }, h)
    const reader = response.body?.getReader()
    await started
    await reader?.read()
    await reader?.cancel()
    finish()
    // The pipeline settles after the caller left; nothing may throw or reject unhandled.
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
})

describe("POST /ask event stream over the real pipeline", () => {
  let dir: string
  let model: Scripted | undefined

  afterEach(async () => {
    await model?.server.close()
    model = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  test("the deltas carry no tags, and the final event carries the checked citations", async () => {
    dir = mkdtempSync(join(tmpdir(), "eido-ask-"))
    const fileDb = openIndex(join(dir, "eido-data.db"))
    ingestMatching(fileDb, 2, "invoice")
    model = await scripted([
      planReply({ terms: ["invoice"], wants: "find" }),
      { deltas: ["Paid ", "[M1] and ", "[M7]."], promptTokens: 1_000_000 },
    ])
    const queue = model.queue
    const h = createApiHandler({
      profile: createProfileStore(fileDb, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ask: (question, caller) =>
        ask(question, {
          timezone: "Etc/UTC",
          db: fileDb,
          queue,
          budgetTokens: 3000,
          ...(caller.onText === undefined ? {} : { onText: caller.onText }),
        }),
    })
    const response = await postStream({ question: "When was it paid?" }, h)
    const events = parseEvents(await response.text())
    const deltas = events.filter((event) => event.event === "delta")
    expect(
      deltas.map((event) => (event.data as { text: string }).text).join("")
    ).toBe("Paid and.")
    const last = events.at(-1)
    expect(last?.event).toBe("final")
    expect(last?.data).toMatchObject({
      answer: "Paid [M1] and.",
      droppedTags: ["M7"],
      coverage: { label: "read 2 of 2 matching messages in full" },
    })
    fileDb.close()
  }, 30_000)
})

describe("GET /ask/readers", () => {
  const get = (
    askReaders: { apple: boolean } | undefined,
    method = "GET"
  ): Promise<Response> =>
    createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
      ...(askReaders === undefined ? {} : { askReaders }),
    })(new Request("http://core.test/ask/readers", { method }))

  test("says whether Apple's model can be asked, and takes nothing else", async () => {
    for (const apple of [true, false]) {
      const response = await get({ apple })
      expect(response.status).toBe(200)
      expect(validateCoreApiAskReaders(await response.json())).toEqual({
        ok: true,
        value: { apple },
      })
    }
    expect((await get({ apple: true }, "POST")).status).toBe(405)
    expect((await get(undefined)).status).toBe(404)
  })
})
