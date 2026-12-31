import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { propose } from "../intents"
import type { ProposeInput } from "../intents"
import { startOutageWatch } from "../outages"
import {
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { contextOf, openRules, workOf } from "./rules.test-support"
import { SOURCES_TIMEOUT_MS } from "./status"
import { offeredTools } from "./tools"
import type { AssistantContext } from "./types"
import { AWAY_AFTER_MS, createAssistantWork } from "./work"

// `connector_health` as the one status answer after an outage (#1477): what core adds, and that the
// rest never waits for core. How the health of each connector reads is in tools.test.ts.

const START = Date.parse("2026-12-21T10:00:00.000Z")
const SYNCED = "2026-12-21T09:55:00.000Z"

let current: Setup | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
  current?.cleanup()
  current = undefined
})

function made(extra: Partial<AssistantContext> = {}): Setup {
  const things = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["things"])
  )
  if (!things.ok) throw new Error(things.errors.join("; "))
  current = setup([things.value, manifest("gmail", MAIL_OPS)])
  openRules(current.db, 1)
  context = contextOf(current, extra)
  return current
}
let context: AssistantContext

async function health(): Promise<Record<string, unknown>> {
  const { db } = context
  const server = createAssistantServer({
    offers: () => offeredTools(db, ["status"], context),
    context: () => context,
  })
  const reply = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "connector_health" },
  })
  const { result } = reply as {
    result?: { structuredContent?: Record<string, unknown> }
  }
  if (result?.structuredContent === undefined)
    throw new Error(JSON.stringify(reply))
  return result.structuredContent
}

const core = (body: unknown) => ({ work: workOf(() => Promise.resolve(body)) })
const source = (connector: string, rest: object = {}) => ({
  connector,
  areas: ["email"],
  syncing: false,
  lastSyncedAt: SYNCED,
  ...rest,
})
const named = (answer: Record<string, unknown>, name: string) =>
  (answer["connectors"] as { name: string }[]).find((c) => c.name === name)

describe("how far eido has read each source", { timeout: 30_000 }, () => {
  it("says when each was last read and which is behind, for the connectors it names", async () => {
    const asked: unknown[] = []
    made({
      work: workOf((job) => {
        asked.push(job)
        return Promise.resolve({
          sources: [
            source("gmail"),
            source("things", { syncing: true, lastSyncedAt: undefined }),
            source("someone-elses"),
          ].map(({ lastSyncedAt, ...rest }) =>
            lastSyncedAt === undefined ? rest : { ...rest, lastSyncedAt }
          ),
        })
      }),
    })
    const answer = await health()
    expect(asked).toEqual([{ kind: "sources" }])
    expect(named(answer, "gmail")).toEqual({
      name: "gmail",
      enabled: true,
      health: "healthy",
      syncing: false,
      lastSyncedAt: SYNCED,
    })
    expect(named(answer, "things")).toEqual({
      name: "things",
      enabled: true,
      health: "healthy",
      syncing: true,
    })
    // Never set up, and core reads nothing there.
    expect(named(answer, "proton-mail")).toEqual({
      name: "proton-mail",
      enabled: false,
      health: "not_set_up",
    })
    expect(JSON.stringify(answer)).not.toContain("someone-elses")
    expect(answer).not.toHaveProperty("core")
  })

  it.each([
    [
      "the older time",
      [{ lastSyncedAt: SYNCED }, { lastSyncedAt: "2026-12-21T09:00:00.000Z" }],
      { syncing: false, lastSyncedAt: "2026-12-21T09:00:00.000Z" },
    ],
    [
      "the one still behind",
      [{ syncing: true }, { lastSyncedAt: "2026-12-21T09:59:00.000Z" }],
      { syncing: true, lastSyncedAt: SYNCED },
    ],
  ])(
    "gives %s for a connector it reads in two parts",
    async (_, parts, expected) => {
      made(core({ sources: parts.map((part) => source("gmail", part)) }))
      expect(named(await health(), "gmail")).toMatchObject(expected)
    }
  )

  it("gives no time for a connector with a part that was never read", async () => {
    const never = { connector: "gmail", areas: ["todos"], syncing: true }
    made(core({ sources: [source("gmail"), never, source("gmail")] }))
    const gmail = named(await health(), "gmail")
    expect(gmail).toMatchObject({ syncing: true })
    expect(gmail).not.toHaveProperty("lastSyncedAt")
  })

  it.each([
    ["another shape", { sources: [{ connector: "gmail", when: "today" }] }],
    ["its failure", { failed: true }],
    ["nothing", undefined],
  ])("says that core is away when it answers with %s", async (_, body) => {
    made(core(body))
    const answer = await health()
    expect(answer["core"]).toBe("away")
    expect(answer["waiting"]).toBe(0)
    expect(named(answer, "gmail")).toEqual({
      name: "gmail",
      enabled: true,
      health: "healthy",
    })
  })

  it("answers at once when core is away, and after five seconds when it stopped answering", async () => {
    const work = createAssistantWork()
    made({ work })
    let answer: Record<string, unknown> | undefined
    void health().then((value) => (answer = value))
    await vi.advanceTimersByTimeAsync(SOURCES_TIMEOUT_MS - 1)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toMatchObject({ core: "away", waiting: 0 })
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    expect(await health()).toMatchObject({ core: "away", waiting: 0 })
    work.stop()
  })
})

describe("what waits, and when eido was last away", { timeout: 30_000 }, () => {
  it("counts what waits only where the rules open something to the party", async () => {
    const { db, policy } = made()
    const waits = (intent: ProposeInput["intent"]) => {
      const result = propose(db, policy, {
        intent,
        origin: "reactive",
        party: "claude",
        waits: true,
      })
      if (!result.ok || result.state !== "pending")
        throw new Error(JSON.stringify(result))
    }
    waits(sample("email.reply"))
    waits(sample("email.forward"))
    waits({ kind: "things.add_todo", args: { title: "Buy stamps" } })
    expect((await health())["waiting"]).toBe(3)
    signedAccess(db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 1, hide: [], act: 0 },
      ],
    })
    expect((await health())["waiting"]).toBe(1)
    signedAccess(db, {})
    expect((await health())["waiting"]).toBe(0)
  })

  it("still says the rest while the rules cannot be read", async () => {
    made(core({ sources: [source("gmail")] }))
    context.access = () => {
      throw new Error("synthetic denial")
    }
    const answer = await health()
    expect(answer).not.toHaveProperty("waiting")
    expect(named(answer, "gmail")).toMatchObject({ lastSyncedAt: SYNCED })
  })

  it("does not say how many wait where the owner had switched that off", async () => {
    made()
    const { access } = context
    context = {
      ...context,
      access: () => ({ ...access(), off: new Set(["approvals_waiting"]) }),
    }
    expect(await health()).not.toHaveProperty("waiting")
  })

  it("names the last outage and nothing before the first", async () => {
    const { db } = made()
    expect(await health()).not.toHaveProperty("lastOutage")
    const watch = startOutageWatch({ db, now: Date.now, log: () => undefined })
    watch.relay(false)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    watch.relay(true)
    expect((await health())["lastOutage"]).toEqual({
      from: "2026-12-21T10:00:00.000Z",
      to: "2026-12-21T10:10:00.000Z",
      reason: "relay_unreachable",
    })
    watch.stop()
  })
})
