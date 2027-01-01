import { describe, expect, it } from "vitest"

import {
  redactText,
  validateStackError,
  validateStackUpdate,
  type StackUpdate,
} from "@eido/schemas"

import type { Ask } from "./checks.ts"
import { github } from "./github.test-support.ts"
import { EMPTY_HISTORY, type Found, type History } from "./history.ts"
import type { Journal } from "./journal.ts"
import { offerPayload, type Credential } from "./offer.ts"
import { createUpdateRoutes, type UpdateRouteDeps } from "./routes.ts"
import {
  createDevice,
  CREDENTIAL_ID,
  ORIGIN,
  RP_ID,
  signUpdate,
} from "./signing.test-support.ts"
import type { UpdateState } from "./state.ts"
import { ID, NEW, OLD } from "./test-support.ts"

const HOUR = 60 * 60_000
const device = createDevice()
const found: Found = {
  from: OLD,
  commit: NEW,
  news: [{ title: "A", text: "B.", kind: "new" }],
  details: ["A change"],
  more: 0,
  databaseChanges: false,
  macSteps: [],
  testsNotRun: [],
  node: ">=24",
}
const journal: Journal = {
  format: 1,
  id: ID,
  kind: "app",
  from: OLD,
  commit: NEW,
  startedAt: 0,
  phase: "building",
  news: [],
}

function setUp(
  options: {
    history?: Partial<History>
    env?: Record<string, string>
    deps?: Partial<UpdateRouteDeps>
    credential?: Credential
    /** GitHub cannot be reached. */
    offline?: boolean
    conclusion?: string
  } = {}
) {
  let now = 10 * 24 * HOUR
  let state: UpdateState = {
    current: OLD,
    journal: undefined,
    history: { ...EMPTY_HISTORY, ...options.history },
    leftover: false,
    running: false,
    turn: "go",
  }
  const log: string[] = []
  const events: string[] = []
  const journals: Journal[] = []
  const deps: UpdateRouteDeps = {
    platform: "darwin",
    now: () => now,
    sleep: (ms) => {
      now += ms
      return Promise.resolve()
    },
    env: () => options.env ?? {},
    plane: () => "single",
    state: () => state,
    running: () => OLD,
    agentLoaded: () => Promise.resolve(true),
    nodeVersion: "v24.3.0",
    diskFull: () => false,
    source: {
      fetchMain: () => Promise.resolve(options.offline !== true),
      main: () => Promise.resolve(NEW),
      isAncestor: () => Promise.resolve(true),
      newer: () => Promise.resolve([NEW]),
      names: () => Promise.resolve([]),
      file: () => Promise.resolve(undefined),
      subjects: () => Promise.resolve(["fix: a change (#1)"]),
      differs: () => Promise.resolve(true),
      fetchFromCheckout: () => Promise.reject(new Error("not asked")),
      has: () => Promise.reject(new Error("not asked")),
      updatable: () => Promise.reject(new Error("not asked")),
      addVersion: () => Promise.reject(new Error("not asked")),
      problemWith: () => Promise.reject(new Error("not asked")),
      prune: () => Promise.reject(new Error("not asked")),
    },
    ask: github({ [NEW]: options.conclusion ?? "success" }),
    stepsDone: () => [],
    webAuthn: () => Promise.resolve({ rpId: RP_ID, origin: ORIGIN }),
    credential: (id) =>
      id === CREDENTIAL_ID
        ? (options.credential ?? {
            publicKey: device.publicKey,
            kind: "passkey",
            revoked: false,
          })
        : undefined,
    writeHistory: (history) => {
      events.push("history")
      state = { ...state, history }
    },
    createJournal: (made) => {
      if (state.journal !== undefined) return false
      events.push("journal")
      journals.push(made)
      state = { ...state, journal: made }
      return true
    },
    startRunner: (fresh) => events.push(`runner ${fresh ? "new" : "again"}`),
    checkout: undefined,
    log: (line) => log.push(line),
    ...options.deps,
  }
  const routes = createUpdateRoutes(deps)
  const call = async (method: string, path: string, body?: unknown) => {
    const reply = await routes.handle(
      method,
      path,
      typeof body === "string" ? body : JSON.stringify(body ?? {})
    )
    if (reply === undefined) throw new Error("no such route")
    if (reply.status >= 400)
      expect(validateStackError(reply.body)).toMatchObject({ ok: true })
    return reply
  }
  const view = async (): Promise<StackUpdate> => {
    const checked = validateStackUpdate((await call("GET", "/update")).body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }
  return {
    routes,
    deps,
    call,
    view,
    log,
    events,
    journals,
    state: () => state,
    setState: (change: Partial<UpdateState>) => {
      state = { ...state, ...change }
    },
    pass: (ms: number) => {
      now += ms
    },
    sign: async (change: Parameters<typeof signUpdate>[2] = {}) => {
      const { offer } = await view()
      if (offer === undefined) throw new Error("no offer")
      return signUpdate(device, offerPayload(offer), change)
    },
  }
}

describe("GET /update", () => {
  it("says what runs and offers what was found", async () => {
    const s = setUp({
      history: { found, lookedAt: 5, installed: { commit: OLD, at: 7 } },
      env: { EIDO_UPDATE_CHECK: "1" },
    })
    const view = await s.view()
    expect(view).toMatchObject({
      running: { commit: OLD, since: "1970-01-01T00:00:00.007Z" },
      daily: true,
      looking: false,
      lookedAt: "1970-01-01T00:00:00.005Z",
      offer: { from: OLD, commit: NEW, details: ["A change"] },
    })
    expect(view.offer).not.toHaveProperty("node")
    expect(view).not.toHaveProperty("blocked")
    expect((await s.view()).offer?.id).toBe(view.offer?.id)
  })

  it("offers nothing found for a version that no longer runs, or while an update runs", async () => {
    const stale = setUp({ history: { found: { ...found, from: NEW } } })
    expect((await stale.view()).offer).toBeUndefined()
    const busy = setUp({ history: { found } })
    busy.setState({ journal })
    expect(await busy.view()).toMatchObject({
      run: { commit: NEW, phase: "building" },
    })
    expect((await busy.view()).offer).toBeUndefined()
  })

  it.each<[StackUpdate["blocked"], Partial<UpdateRouteDeps>, Partial<Found>?]>([
    ["unsupported", { platform: "win32" }],
    ["split_plane", { plane: () => "split" }],
    ["no_login_agent", { agentLoaded: () => Promise.resolve(false) }],
    ["no_running_version", { running: () => undefined }],
    ["newer_node_needed", {}, { node: ">=25" }],
    ["newer_node_needed", {}, { node: "whatever is newest" }],
    ["disk_full", { diskFull: () => true }],
  ])("is blocked: %s", async (blocked, deps, change) => {
    const s = setUp({ deps, history: { found: { ...found, ...change } } })
    const view = await s.view()
    expect(view.blocked).toBe(blocked)
    expect(view.offer).toBeUndefined()
  })
})

describe("POST /update/look", () => {
  it("answers at once and has the offer when the look is done", async () => {
    const s = setUp({ history: { lookProblem: "offline" } })
    const reply = await s.call("POST", "/update/look")
    expect(reply).toMatchObject({ status: 202, body: { looking: true } })
    // A second press while it looks asks nothing more.
    expect((await s.call("POST", "/update/look")).status).toBe(202)
    await s.routes.settled()
    const view = await s.view()
    expect(view.looking).toBe(false)
    expect(view.lookProblem).toBeUndefined()
    expect(view.offer).toMatchObject({
      commit: NEW,
      details: ["A change"],
      databaseChanges: true,
    })
    expect(s.events).toEqual(["history"])
  })

  it("does not call a look over without what it found, when it ends during an answer", async () => {
    let meanwhile = () => Promise.resolve()
    const s = setUp({
      deps: { agentLoaded: () => meanwhile().then(() => true) },
    })
    await s.call("POST", "/update/look")
    meanwhile = () => s.routes.settled()
    const view = await s.view()
    expect(view.looking).toBe(true)
    expect(await s.view()).toMatchObject({
      looking: false,
      offer: { commit: NEW },
    })
  })

  it("keeps what it had when there is no network, and drops it when its tests failed", async () => {
    const offline = setUp({ offline: true, history: { found } })
    await offline.call("POST", "/update/look")
    await offline.routes.settled()
    expect(await offline.view()).toMatchObject({
      lookProblem: "offline",
      offer: { commit: NEW },
    })
    expect(offline.state().history.lookedAt).toBeUndefined()
    const failed = setUp({ conclusion: "failure", history: { found } })
    await failed.call("POST", "/update/look")
    await failed.routes.settled()
    const view = await failed.view()
    expect(view.lookProblem).toBe("checks_failed")
    expect(view.offer).toBeUndefined()
    expect(view.lookedAt).toBeDefined()
  })

  it("writes nothing over an update that began meanwhile", async () => {
    const s = setUp()
    await s.call("POST", "/update/look")
    s.setState({ journal })
    await s.routes.settled()
    expect(s.events).toEqual([])
  })

  it("can look again after a look that broke", async () => {
    let broken = true
    const s = setUp({
      deps: {
        agentLoaded: () => Promise.resolve(true),
        stepsDone: () => {
          if (broken) throw new Error("the disk is full")
          return []
        },
      },
    })
    await s.call("POST", "/update/look")
    await s.routes.settled()
    expect(s.log.join()).toContain("the disk is full")
    expect(await s.view()).toMatchObject({ looking: false })
    broken = false
    s.pass(60_000)
    await s.call("POST", "/update/look")
    await s.routes.settled()
    expect((await s.view()).offer).toBeDefined()
  })

  it("asks GitHub once a minute at most, however often it is pressed", async () => {
    let asked = 0
    const passed = github({ [NEW]: "success" })
    const ask: Ask = (url) => {
      asked++
      return passed(url)
    }
    const s = setUp({ deps: { ask } })
    const look = async () => {
      expect((await s.call("POST", "/update/look")).status).toBe(202)
      await s.routes.settled()
      return asked
    }
    const once = await look()
    expect(once).toBeGreaterThan(0)
    for (let press = 0; press < 5; press++) expect(await look()).toBe(once)
    expect((await s.view()).offer).toBeDefined()
    s.pass(60_000)
    expect(await look()).toBe(once * 2)
    // A look that never reached GitHub cost nothing, so the next may be at once.
    const away = setUp({ offline: true })
    for (const expected of [1, 2]) {
      await away.call("POST", "/update/look")
      await away.routes.settled()
      expect(away.events).toHaveLength(expected)
    }
  })

  it.each<[number, string, Partial<UpdateRouteDeps>]>([
    [501, "unsupported", { platform: "win32" }],
    [501, "unsupported", { plane: () => "split" }],
    [409, "unavailable", { running: () => undefined }],
  ])("refuses with %i %s", async (status, error, deps) => {
    const s = setUp({ deps })
    expect(await s.call("POST", "/update/look")).toMatchObject({
      status,
      body: { error },
    })
  })

  it("refuses while an update runs", async () => {
    const s = setUp()
    s.setState({ journal })
    expect((await s.call("POST", "/update/look")).status).toBe(409)
  })
})

describe("a version eido went back from", () => {
  it("is not offered at the next look, but when the owner asks for it", async () => {
    const s = setUp({ history: { wentBack: NEW } })
    await s.call("POST", "/update/look")
    await s.routes.settled()
    const held = await s.view()
    expect(held.offer).toBeUndefined()
    expect(held.wentBackFrom).toBe(NEW)
    const again = await s.call("POST", "/update/again")
    expect(again).toMatchObject({
      status: 200,
      body: { offer: { commit: NEW } },
    })
    // What is signed still says that it did not work here.
    expect((await s.view()).wentBackFrom).toBe(NEW)
    expect((await s.call("POST", "/update/start", await s.sign())).status).toBe(
      202
    )
    expect((await s.call("POST", "/update/again")).status).toBe(409)
  })

  it("does not keep a newer one from being offered", async () => {
    const s = setUp({ history: { found, wentBack: "c".repeat(40) } })
    const view = await s.view()
    expect(view.offer?.commit).toBe(NEW)
    expect(view).not.toHaveProperty("wentBackFrom")
  })
})

describe("POST /update/start", () => {
  const history = { found }

  it("does not wait for a look that runs, and lets it write nothing", async () => {
    let answer: (value: undefined) => void = () => undefined
    let signal: AbortSignal | undefined
    const s = setUp({ history })
    const start = await s.sign()
    const { source } = s.deps
    source.fetchMain = (given) => {
      signal = given
      return new Promise((resolve) => {
        answer = () => resolve(false)
        given?.addEventListener("abort", () => resolve(false))
      })
    }
    await s.call("POST", "/update/look")
    const reply = await s.call("POST", "/update/start", start)
    answer(undefined)
    expect(reply.status).toBe(202)
    expect(signal?.aborted).toBe(true)
    await s.routes.settled()
    expect(s.state().history.lookProblem).toBeUndefined()
    expect(s.events).toEqual(["history", "journal", "runner new"])
  })

  it("first has what the last update left behind removed, and uses nothing up until it is", async () => {
    const s = setUp({ history })
    s.setState({ leftover: true })
    s.deps.startRunner = (fresh) => {
      s.events.push(`runner ${fresh ? "new" : "again"}`)
      if (!fresh) s.setState({ leftover: false })
    }
    const start = await s.sign()
    expect((await s.call("POST", "/update/start", start)).status).toBe(202)
    expect(s.events).toEqual([
      "runner again",
      "history",
      "journal",
      "runner new",
    ])

    const stubborn = setUp({ history })
    stubborn.setState({ leftover: true })
    const signed = await stubborn.sign()
    const refused = await stubborn.call("POST", "/update/start", signed)
    expect(refused.status).toBe(409)
    expect(stubborn.state().history.spent).toEqual([])
    stubborn.setState({ leftover: false })
    expect((await stubborn.call("POST", "/update/start", signed)).status).toBe(
      202
    )
  })

  it("refuses when another version came to run while it waited", async () => {
    const s = setUp({ history })
    const start = await s.sign()
    s.setState({ leftover: true })
    s.deps.startRunner = () => {
      s.setState({ leftover: false })
      s.deps.running = () => "c".repeat(40)
    }
    expect((await s.call("POST", "/update/start", start)).status).toBe(404)
    expect(s.journals).toEqual([])
  })

  it("says in the log which versions, short enough not to be blotted out", async () => {
    const s = setUp({ history })
    await s.call("POST", "/update/start", await s.sign())
    const line = s.log.find((entry) => entry.includes("approved")) ?? ""
    expect(redactText(line)).toContain("aaaaaaa to bbbbbbb")
  })

  it("uses the offer up on the disk, then writes the journal, then starts the runner", async () => {
    const s = setUp({ history, deps: { checkout: "/dev/eido" } })
    const start = await s.sign()
    const reply = await s.call("POST", "/update/start", start)
    expect(reply).toMatchObject({
      status: 202,
      body: { run: { commit: NEW, phase: "getting" } },
    })
    expect(s.events).toEqual(["history", "journal", "runner new"])
    expect(s.state().history.spent).toHaveLength(1)
    expect(s.journals[0]).toMatchObject({
      kind: "app",
      from: OLD,
      commit: NEW,
      checkout: "/dev/eido",
      news: found.news,
    })
  })

  it("starts one update for two approvals at once", async () => {
    const s = setUp({ history })
    const start = await s.sign()
    const replies = await Promise.all([
      s.call("POST", "/update/start", start),
      s.call("POST", "/update/start", start),
    ])
    expect(replies.map(({ status }) => status).sort()).toEqual([202, 409])
    expect(s.events.filter((e) => e === "runner new")).toHaveLength(1)
  })

  it("never accepts an approval again, not even after the update is over", async () => {
    const s = setUp({ history })
    const start = await s.sign()
    await s.call("POST", "/update/start", start)
    expect((await s.call("POST", "/update/start", start)).status).toBe(409)
    s.setState({ journal: undefined })
    expect((await s.call("POST", "/update/start", start)).status).toBe(404)
    expect(s.journals).toHaveLength(1)
  })

  it("refuses an offer that is on the disk as used", async () => {
    const s = setUp({ history })
    const start = await s.sign()
    const id = (await s.view()).offer?.id ?? ""
    s.setState({ history: { ...s.state().history, spent: [id] } })
    expect((await s.call("POST", "/update/start", start)).status).toBe(404)
    expect(s.journals).toEqual([])
  })

  it("refuses one that ran out, was edited, or is for another running version", async () => {
    const late = setUp({ history })
    const start = await late.sign()
    late.pass(31 * 60_000)
    expect((await late.call("POST", "/update/start", start)).status).toBe(404)
    const edited = setUp({ history })
    const signed = await edited.sign()
    for (const payload of [
      signed.payload.replace(NEW, "c".repeat(40)),
      `${signed.payload} `,
    ])
      expect(
        (await edited.call("POST", "/update/start", { ...signed, payload }))
          .status
      ).toBe(404)
    let running = OLD
    const moved = setUp({ history, deps: { running: () => running } })
    const approval = await moved.sign()
    running = "c".repeat(40)
    expect((await moved.call("POST", "/update/start", approval)).status).toBe(
      404
    )
    for (const s of [late, edited, moved]) expect(s.events).toEqual([])
  })

  it("refuses a signature that is not the owner's, and keeps the offer for the real one", async () => {
    const s = setUp({ history })
    const forged = await s.sign({ origin: "https://evil.example.invalid" })
    expect(await s.call("POST", "/update/start", forged)).toMatchObject({
      status: 403,
      body: { error: "invalid_body", message: "the approval was refused" },
    })
    expect(s.log.join()).toContain("wrong_origin")
    expect(s.events).toEqual([])
    const revoked = setUp({
      history,
      credential: {
        publicKey: device.publicKey,
        kind: "passkey",
        revoked: true,
      },
    })
    expect(
      (await revoked.call("POST", "/update/start", await revoked.sign())).status
    ).toBe(403)
    expect((await s.call("POST", "/update/start", await s.sign())).status).toBe(
      202
    )
  })

  it("refuses a body that is none, and a Mac that cannot update itself", async () => {
    const s = setUp({ history })
    for (const body of ["{", {}, { payload: "{}" }])
      expect((await s.call("POST", "/update/start", body)).status).toBe(400)
    let full = false
    const late = setUp({ history, deps: { diskFull: () => full } })
    const start = await late.sign()
    full = true
    expect(await late.call("POST", "/update/start", start)).toMatchObject({
      status: 501,
      body: { error: "unsupported" },
    })
    expect(late.events).toEqual([])
  })

  it("says busy when the terminal's update got ahead", async () => {
    const s = setUp({ history, deps: { createJournal: () => false } })
    expect((await s.call("POST", "/update/start", await s.sign())).status).toBe(
      409
    )
    expect(s.events).toEqual(["history"])
  })
})

describe("the rest", () => {
  const last = {
    from: OLD,
    commit: NEW,
    result: "installed" as const,
    at: "2026-01-02T03:04:05.000Z",
    news: [],
    seen: false,
  }
  it("remembers that the owner read how it ended, once", async () => {
    const s = setUp({ history: { last } })
    expect(await s.call("POST", "/update/seen")).toMatchObject({
      status: 200,
      body: { last: { seen: true } },
    })
    await s.call("POST", "/update/seen")
    expect(s.events).toEqual(["history"])
  })

  it("leaves every other route to the supervisor", async () => {
    const { routes } = setUp()
    for (const [method, path] of [
      ["GET", "/jobs"],
      ["POST", "/update"],
      ["GET", "/update/start"],
      ["POST", "/update/start?x=1"],
    ] as const)
      expect(await routes.handle(method, path, "")).toBeUndefined()
  })

  it("looks once a day when it is turned on, and an hour after a look that failed", async () => {
    const on = setUp({ env: { EIDO_UPDATE_CHECK: "1" } })
    on.routes.tick()
    await on.routes.settled()
    expect(on.events).toEqual(["history"])
    on.pass(23 * HOUR)
    on.routes.tick()
    await on.routes.settled()
    expect(on.events).toHaveLength(1)
    on.pass(HOUR)
    on.routes.tick()
    await on.routes.settled()
    expect(on.events).toHaveLength(2)
    // The clock was set back a year.
    on.pass(-365 * 24 * HOUR)
    on.routes.tick()
    await on.routes.settled()
    expect(on.events).toHaveLength(3)

    const offline = setUp({ env: { EIDO_UPDATE_CHECK: "1" }, offline: true })
    offline.routes.tick()
    await offline.routes.settled()
    offline.pass(HOUR / 2)
    offline.routes.tick()
    await offline.routes.settled()
    expect(offline.events).toHaveLength(1)
    offline.pass(HOUR / 2)
    offline.routes.tick()
    await offline.routes.settled()
    expect(offline.events).toHaveLength(2)
  })

  it("asks GitHub nothing by itself when that is off, or while an update runs", async () => {
    const off = setUp()
    off.routes.tick()
    const busy = setUp({ env: { EIDO_UPDATE_CHECK: "1" } })
    busy.setState({ journal, turn: "go" })
    busy.routes.tick()
    await off.routes.settled()
    await busy.routes.settled()
    expect([...off.events, ...busy.events]).toEqual([])
  })

  it("has an update that was cut off finished", () => {
    const s = setUp()
    s.setState({ journal, turn: "recover" })
    s.routes.tick()
    expect(s.events).toEqual(["runner again"])
  })

  it("has what an update that ended left behind removed, once", () => {
    const s = setUp({ env: { EIDO_UPDATE_CHECK: "1" } })
    s.setState({ leftover: true })
    s.routes.tick()
    expect(s.events).toEqual(["runner again"])
    // Its own runner, or the one just started, is at it.
    s.setState({ running: true })
    s.routes.tick()
    expect(s.events).toEqual(["runner again"])
  })
})
