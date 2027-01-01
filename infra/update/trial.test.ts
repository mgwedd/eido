import { sep } from "node:path"
import { describe, expect, it, vi } from "vitest"

import type { Deps } from "../stack/cli.ts"
import { RUN, world } from "../stack/test-support.ts"
import type { Journal } from "./journal.ts"
import { ID, NEW, OLD } from "./test-support.ts"
import { databasesIn, MIGRATE_MS, trial, TRIAL_LINE } from "./trial.ts"

const ROOT = `/s/app/versions/${NEW}`
const states = {
  gate: { path: "/g/gate.db", there: true, schema: "1" },
  core: { path: "/c/core.db", there: true, schema: "1" },
}
const trying: Journal = {
  format: 1,
  id: ID,
  kind: "app",
  from: OLD,
  commit: NEW,
  startedAt: 0,
  phase: "trying",
  news: [],
  copied: states,
}

/** A version whose gate and core answer `/trial` with `answers`. */
function setUp(
  options: Parameters<typeof world>[0] = {},
  answers: Partial<Record<"gate" | "core", unknown>> = {}
) {
  const w = world(options)
  // What the checks before a start read, as the version's own directory has it.
  for (const [path, text] of [...w.files])
    if (path.startsWith("/repo/"))
      w.files.set(path.replace("/repo", ROOT), text)
  const fetch: Deps["fetch"] = async (url) => {
    const answered = await w.deps.fetch(url)
    const name = url.includes(":8791/trial")
      ? "gate"
      : url.includes(":8789/trial")
        ? "core"
        : undefined
    if (name === undefined) return answered
    return new Response(
      JSON.stringify(
        name in answers ? answers[name] : { ok: true, schema: 1, commit: NEW }
      )
    )
  }
  const run = (check = false, journal: Journal | undefined = trying) =>
    trial(
      {
        ...w.deps,
        fetch,
        repoRoot: ROOT,
        journal: () => journal,
        orphaned: () => orphaned.now,
      },
      check
    )
  /** The runner that started it is gone. */
  const orphaned = { now: false }
  return { w, run, orphaned }
}

describe("a trial", () => {
  // Found before eido stops: after the switch nothing would be left to finish the update.
  it.each([
    "../stack/supervisor.ts",
    "../stack/supervisor-server.ts",
    "./turn.ts",
  ])(
    "refuses a version that cannot load %s, before anything stops",
    async (part) => {
      vi.doMock(part, () => {
        throw new Error("no such export")
      })
      try {
        const { w, run } = setUp()
        expect(await run(true, { ...trying, phase: "building" })).toBe(1)
        expect(w.err.join("\n")).toContain(
          "FAIL: this version cannot load what keeps eido running"
        )
        expect(w.procs).toEqual([])
      } finally {
        vi.doUnmock(part)
      }
    }
  )

  it("starts all three with nothing on, asks them, and stops them again", async () => {
    const { w, run } = setUp()
    expect(await run()).toBe(0)
    expect(w.procs.map(({ spec }) => spec.name)).toEqual([
      "gate",
      "core",
      "web",
    ])
    for (const { spec, alive } of w.procs) {
      expect(spec.env).toMatchObject({
        EIDO_TRIAL: "1",
        EIDO_RUNNING_COMMIT: NEW,
      })
      expect(spec.cwd).toContain(ROOT)
      expect(alive).toBe(false)
    }
    // No pid file is left for a heal to take for a crash.
    expect([...w.files.keys()].filter((p) => p.endsWith(".pid"))).toEqual([])
    expect(w.out.join("\n")).not.toMatch(TRIAL_LINE)
  })

  it("does not wait for a socket that a trial never opens", async () => {
    const { w, run } = setUp()
    const launch = w.deps.launch
    w.deps.launch = (spec, options) => {
      const launched = launch(spec, options)
      w.files.delete(`${RUN}/gate-data-plane.sock`)
      return launched
    }
    expect(await run()).toBe(0)
  })

  it.each<[string, Parameters<typeof setUp>[1], string]>([
    [
      "the gate's database",
      { gate: { ok: false, schema: 1, problem: "database" } },
      "database_failed",
    ],
    [
      "the checkpoint",
      { gate: { ok: false, schema: 1, problem: "checkpoint" } },
      "did_not_start",
    ],
    [
      "core, without a word",
      { core: { ok: false, schema: 1 } },
      "did_not_start",
    ],
    ["an answer that is none", { core: { fine: true } }, "did_not_answer"],
    [
      "another version that answers",
      { gate: { ok: true, schema: 1, commit: OLD } },
      "did_not_start",
    ],
  ])("fails for %s", async (_, answers, why) => {
    const { w, run } = setUp({}, answers)
    expect(await run()).toBe(1)
    expect(TRIAL_LINE.exec(w.out.join("\n"))?.[1]).toBe(why)
    expect(w.procs.some(({ alive }) => alive)).toBe(false)
  })

  it("gives the gate and core the time a large database takes to migrate, and no part more", async () => {
    const slow = setUp()
    const fetch = slow.w.deps.fetch
    let since: number | undefined
    slow.w.deps.fetch = (url) => {
      since ??= slow.w.deps.clock.now()
      return url.includes(":8789") &&
        slow.w.deps.clock.now() - since < 9 * 60_000
        ? Promise.reject(new Error("refused"))
        : fetch(url)
    }
    expect(await slow.run()).toBe(0)
    const limits = Object.fromEntries(
      slow.w.procs.map(({ spec }) => [spec.name, spec.readyTimeoutMs])
    )
    expect(limits).toMatchObject({ gate: MIGRATE_MS, core: MIGRATE_MS })
    expect(limits["web"]).toBeLessThan(MIGRATE_MS)
  })

  it("stops and starts nothing more once the runner that asked for it is gone", async () => {
    vi.useFakeTimers()
    try {
      const { w, run, orphaned } = setUp()
      const { launch } = w.deps
      w.deps.launch = (spec, options) => {
        const launched = launch(spec, options)
        orphaned.now = spec.name === "core"
        return launched
      }
      const answers = w.deps.fetch
      // Core migrates, and would for a long time yet.
      w.deps.fetch = (url) =>
        url.includes(":8789")
          ? Promise.reject(new Error("refused"))
          : answers(url)
      const { sleep } = w.deps.clock
      w.deps.clock.sleep = async (ms) => {
        await sleep(ms)
        await vi.advanceTimersByTimeAsync(ms)
      }
      const before = w.deps.clock.now()
      expect(await run()).toBe(1)
      expect(w.deps.clock.now() - before).toBeLessThan(60_000)
      expect(w.procs.map(({ spec }) => spec.name)).toEqual(["gate", "core"])
      expect(w.procs.some(({ alive }) => alive)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves the version alone that was put back while it was still busy", async () => {
    const { w, run, orphaned } = setUp()
    const theirs = JSON.stringify({
      name: "gate",
      pid: 4242,
      marker: "src/main.ts",
      mode: "prod",
    })
    const { launch } = w.deps
    w.deps.launch = (spec, options) => {
      const launched = launch(spec, options)
      orphaned.now = true
      queueMicrotask(() => w.files.set(`${RUN}/gate.pid`, theirs))
      return launched
    }
    expect(await run()).toBe(1)
    expect(w.files.get(`${RUN}/gate.pid`)).toBe(theirs)
  })

  it("fails when a part exits, or never answers", async () => {
    const exits = setUp({ failToStart: "core" })
    expect(await exits.run()).toBe(1)
    expect(exits.w.out.at(-1)).toBe("trial: did_not_start")
    const silent = setUp()
    silent.w.deps.fetch = () => Promise.reject(new Error("refused"))
    // The world's own fetch is what setUp asks first.
    expect(await silent.run()).toBe(1)
    expect(silent.w.out.at(-1)).toBe("trial: did_not_answer")
  })

  it("checks what a start checks and starts nothing", async () => {
    const good = setUp()
    const building = { ...trying, phase: "building" } as const
    expect(await good.run(true, building)).toBe(0)
    expect(good.w.procs).toEqual([])
    // For a runner from a version that has fewer databases than this one.
    expect(databasesIn(good.w.out.join("\n"))).toEqual({
      gate: expect.stringMatching(/[\\/]gate[\\/]eido-control\.db$/) as string,
      clean: expect.stringMatching(/[\\/]gate[\\/]eido-clean\.db$/) as string,
      "stand-ins": expect.stringMatching(
        /[\\/]gate[\\/]eido-stand-ins\.db$/
      ) as string,
      core: expect.stringMatching(/[\\/]core[\\/]eido-data\.db$/) as string,
    })
    expect(databasesIn("checked: all good")).toEqual({})
    expect(databasesIn('databases: {"gate":"/a/../b//g.db"}')).toEqual({
      gate: ["", "b", "g.db"].join(sep),
    })
    expect(() => databasesIn('databases: {"gate":"g.db"}')).toThrow(
      "needs a whole path"
    )
    for (const line of ['{"../x":"/x.db"}', '{"gate":7}'])
      expect(() => databasesIn(`a line\ndatabases: ${line}\n`)).toThrow(
        "where its databases are"
      )
    const bad = setUp({ settings: { text: "" } })
    bad.w.deps.env = {}
    expect(await bad.run(true, building)).toBe(1)
    expect(bad.w.err.join("\n")).toContain("EIDO_GATE_KEYCHAIN_PATH is not set")
  })

  it("is for the update alone", async () => {
    for (const [check, journal] of [
      [false, undefined],
      [false, { ...trying, commit: OLD }],
      [false, { ...trying, phase: "building" }],
      [true, trying],
    ] as const) {
      const { w } = setUp()
      expect(
        await trial(
          {
            ...w.deps,
            repoRoot: ROOT,
            journal: () => journal,
            orphaned: () => false,
          },
          check
        )
      ).toBe(2)
      expect(w.procs).toEqual([])
    }
    const { w } = setUp()
    // From a checkout, which is no version.
    expect(
      await trial(
        { ...w.deps, journal: () => trying, orphaned: () => false },
        false
      )
    ).toBe(2)
  })
})
