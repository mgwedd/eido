import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Intent } from "@eido/schemas"
import { accessState } from "../access/layers"
import { ArgumentError } from "./args"
import {
  decidePending,
  editIntent,
  expireAllLapsed,
  propose,
  transition,
} from "../intents"
import { auditRows, sample, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { CALL_LIMIT, createAssistantServer } from "./mcp"
import { readRequestKey, REQUEST_KEY_SCHEMA } from "./request-key"
import { contextOf, openRules } from "./rules.test-support"
import { offeredTools } from "./tools"

const DAY = 86_400_000
const TODO = { title: "Buy rope", request_key: "rope-0001" }

let s: Setup
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  s = setup()
  openRules(s.db, 1)
})
afterEach(() => {
  s.cleanup()
  vi.useRealTimers()
})

function connect() {
  const context = contextOf(s)
  const server = createAssistantServer({
    offers: () =>
      offeredTools(s.db, ["proposals", "status"], {
        party: "claude",
        access: () => accessState(s.db),
      }),
    context: () => context,
  })
  const send = async (method: string, params?: unknown) => {
    const reply = await server.handle({ jsonrpc: "2.0", id: 1, method, params })
    if (reply === undefined || !("result" in reply))
      throw new Error(JSON.stringify(reply))
    return reply.result as {
      isError?: true
      content: [{ text: string }]
      structuredContent: Record<string, unknown>
      tools: {
        name: string
        inputSchema: { required?: string[]; properties: object }
        annotations: Record<string, boolean>
      }[]
    }
  }
  return {
    list: async () => (await send("tools/list")).tools,
    call: (name: string, args: Record<string, unknown>) =>
      send("tools/call", { name, arguments: args }),
  }
}
const add = (args: Record<string, unknown> = {}) =>
  connect().call("propose_things_todo", { ...TODO, ...args })
const count = () =>
  Number(s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"])
const idOf = (reply: { structuredContent: Record<string, unknown> }) =>
  String(reply.structuredContent["proposalId"])

describe("what a client is told", () => {
  it("asks every proposing tool for a key, and says when to use it again", async () => {
    const tools = await connect().list()
    const group = tools.find(({ name }) => name === "propose_group")
    expect(group?.annotations["idempotentHint"]).toBe(true)
    expect(JSON.stringify(group?.inputSchema)).toContain('"request_key"')
    const proposing = tools.filter(
      // A suggested routine is no proposal, and the same one is never kept twice.
      ({ name }) =>
        name.startsWith("propose_") &&
        name !== "propose_group" &&
        name !== "propose_routine"
    )
    const names = proposing.map(({ name }) => name)
    expect(proposing.length).toBeGreaterThan(3)
    for (const { inputSchema, annotations } of proposing) {
      expect(inputSchema.required).toContain("request_key")
      expect(inputSchema.properties).toHaveProperty(
        "request_key",
        REQUEST_KEY_SCHEMA
      )
      expect(annotations["idempotentHint"]).toBe(true)
      expect(annotations["readOnlyHint"]).toBe(false)
    }
    for (const { name, inputSchema } of tools)
      if (!names.includes(name))
        expect(inputSchema.properties ?? {}).not.toHaveProperty("request_key")
    expect(REQUEST_KEY_SCHEMA.description).toMatch(
      /answer is lost, send the very same call with the same key/
    )
    expect(REQUEST_KEY_SCHEMA.description).toContain("takes a new key")
  })
})

describe("the same call sent again with its key", () => {
  const LIFE: [string, (id: string) => void, Record<string, unknown>][] = [
    ["waits", () => undefined, { state: "pending" }],
    [
      "was approved",
      (id) => decidePending(s.db, id, "approved", "approver"),
      { state: "approved" },
    ],
    [
      "is done",
      (id) => {
        decidePending(s.db, id, "approved", "approver")
        transition(s.db, id, "executed", "executor")
      },
      { state: "executed" },
    ],
    [
      "was turned down",
      (id) =>
        decidePending(s.db, id, "rejected", "approver", {
          reason: "not_needed",
        }),
      { state: "rejected", reason: "not_needed" },
    ],
    [
      "failed",
      (id) => {
        decidePending(s.db, id, "approved", "approver")
        transition(s.db, id, "failed", "executor", "upstream_error")
      },
      { state: "failed", reason: "upstream_error" },
    ],
    [
      "lapsed",
      () => vi.setSystemTime(Date.now() + 14 * DAY),
      { state: "lapsed", reason: "lapsed_waited" },
    ],
    [
      "was reworded by the owner",
      (id) => {
        const intent: Intent = {
          kind: "things.add_todo",
          args: { title: "Buy 20 m of rope" },
        }
        if (!editIntent(s.db, s.policy, id, intent, "approver").ok)
          throw new Error("not edited")
      },
      { state: "pending", edited: true },
    ],
  ]

  it.each(LIFE)(
    "answers with the proposal it made, which %s",
    async (_word, live, status) => {
      const first = await add()
      expect(first.structuredContent).toMatchObject({ state: "pending" })
      live(idOf(first))
      const before = count()
      const again = await add()
      expect(again.isError).toBeUndefined()
      expect(again.structuredContent).toMatchObject({
        proposalId: idOf(first),
        repeated: true,
        ...status,
      })
      expect(String(again.structuredContent["next"])).toContain(
        "nothing new was made"
      )
      expect(count()).toBe(before)
    }
  )

  it("does so before the tool reads anything, so what changed since makes no second one", async () => {
    const read = vi.fn(() => ({ status: 404, body: {} }))
    const context = contextOf(s, { dataPlane: read })
    const server = createAssistantServer({
      offers: () => offeredTools(s.db, ["proposals"], context),
      context: () => context,
    })
    const project = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "propose_things_todo", arguments: TODO },
    }
    await server.handle(project)
    read.mockClear()
    await server.handle(project)
    expect(read).not.toHaveBeenCalled()
    expect(count()).toBe(1)
  })

  it("makes one proposal of two calls at the same time", async () => {
    const { call } = connect()
    const replies = await Promise.all([
      call("propose_things_todo", TODO),
      call("propose_things_todo", TODO),
    ])
    expect(new Set(replies.map(idOf)).size).toBe(1)
    expect(count()).toBe(1)
  })
})

describe("a key", () => {
  it("that comes back with anything else is an error with a plain reason", async () => {
    const first = await add()
    for (const other of [{ title: "Buy ropes" }, { notes: "10 mm" }]) {
      const reply = await add(other)
      expect(reply.isError).toBe(true)
      expect(reply.content[0].text).toBe(
        "this request_key already names a different proposal; a new or changed proposal needs a new key"
      )
    }
    const { call } = connect()
    const tool = await call("propose_things_project", TODO)
    expect(tool.isError).toBe(true)
    expect(count()).toBe(1)
    expect(idOf(await add())).toBe(idOf(first))
  })

  it.each([
    ["missing", undefined],
    ["short", "rope-1"],
    ["long", "r".repeat(65)],
    ["odd", "rope 0001"],
    ["a number", 12345678],
  ])("that is %s is refused, and nothing is stored", async (_word, value) => {
    const reply = await add({ request_key: value })
    expect(reply.isError).toBe(true)
    expect(reply.content[0].text).toContain("request_key")
    expect(auditRows(s.db).at(-1)?.action).toBe(
      "assistant.tool_call.invalid_arguments"
    )
    expect(count()).toBe(0)
  })

  it("counts as a call without a usable key too, so no client can fill the log", async () => {
    const client = connect()
    const bad = () => client.call("propose_things_todo", { title: "Buy rope" })
    for (let i = 0; i < CALL_LIMIT; i += 1) await bad()
    const last = await bad()
    expect(last.content[0].text).toMatch(/^Too many calls/)
    expect(count()).toBe(0)
  })

  it("is free again when the call was refused", async () => {
    const refused = await add({ deadline: "soon" })
    expect(refused.isError).toBe(true)
    expect((await add()).structuredContent).toMatchObject({ state: "pending" })
  })

  it("of eido's own says nothing to a connector", async () => {
    const own = propose(s.db, s.policy, {
      intent: sample("email.forward"),
      origin: "reactive",
      requestKey: { key: TODO.request_key, call: "0".repeat(64) },
    })
    expect(own.ok).toBe(true)
    expect((await add()).structuredContent).not.toHaveProperty("repeated")
  })

  it("is not part of what the tool is given", () => {
    const { requestKey, args } = readRequestKey("propose_things_todo", TODO)
    expect(args).toEqual({ title: "Buy rope" })
    expect(requestKey.key).toBe("rope-0001")
    expect(
      readRequestKey("propose_things_project", TODO).requestKey.call
    ).not.toBe(requestKey.call)
    expect(() => readRequestKey("x", {})).toThrow(ArgumentError)
  })
})

describe("limits", () => {
  it("still count a repeat as a call", async () => {
    const { call } = connect()
    for (let i = 0; i < CALL_LIMIT; i += 1)
      await call("propose_things_todo", TODO)
    const reply = await call("propose_things_todo", TODO)
    expect(reply.content[0].text).toContain("Too many calls")
    expect(count()).toBe(1)
  })

  it.each([
    ["", [], "lapsed"],
    [" but not where dates are hidden", ["when" as const], "pending"],
  ])(
    "invariant: say that a change lapsed as its event began,%s",
    async (_, hide, state) => {
      openRules(s.db, 1, { hide })
      const start = new Date(Date.now() + DAY).toISOString()
      const intent = sample("calendar.delete")
      const made = propose(s.db, s.policy, {
        intent: { kind: intent.kind, args: intent.args },
        origin: "reactive",
        party: "claude",
        rationale: "",
        eventStart: start,
      })
      if (!made.ok) throw new Error(made.code)
      const proposalIds = [made.intentId]
      const status = async () =>
        (await connect().call("proposal_status", { proposalIds }))
          .structuredContent["proposals"]
      expect(await status()).toMatchObject([{ state: "pending" }])
      vi.setSystemTime(Date.parse(start))
      expect(await status()).toEqual([{ proposalId: made.intentId, state }])
    }
  )

  it("let a lapsed proposal be asked for afresh with a new key", async () => {
    const first = await add()
    vi.setSystemTime(Date.now() + 14 * DAY)
    expect(expireAllLapsed(s.db, Date.now())).toBe(1)
    const fresh = await add({ request_key: "rope-0002" })
    expect(fresh.structuredContent).toMatchObject({ state: "pending" })
    expect(idOf(fresh)).not.toBe(idOf(first))
  })
})
