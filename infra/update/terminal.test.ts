import { describe, expect, it } from "vitest"

import { EMPTY_HISTORY } from "./history.ts"
import type { Journal, UpdateLast } from "./journal.ts"
import type { UpdateState } from "./state.ts"
import { endingOf, terminalUpdate, type TerminalDeps } from "./terminal.ts"
import { ID, NEW, OLD } from "./test-support.ts"

const last = (change: Partial<UpdateLast> = {}): UpdateLast => ({
  from: OLD,
  commit: NEW,
  result: "installed",
  at: "2026-01-02T03:04:05.000Z",
  news: [],
  seen: false,
  ...change,
})

function setUp(
  options: {
    head?: string
    dirty?: string
    running?: string
    installed?: string
    journal?: Journal
    runnerAlive?: boolean
    /** What the runner does at each look after it was started. */
    runs?: ((t: { state: UpdateState }) => void)[]
    older?: boolean
    updatable?: boolean
    inCheckout?: boolean
    raced?: boolean
    repoRoot?: string
  } = {}
) {
  let now = 0
  const t = {
    state: {
      current: options.installed,
      journal: options.journal,
      history: EMPTY_HISTORY,
      leftover: false,
      running: false,
      turn: "go",
    } as UpdateState,
  }
  const runs = [...(options.runs ?? [])]
  const out: string[] = []
  const err: string[] = []
  const written: string[] = []
  const started: boolean[] = []
  const stopped: number[] = []
  let log = "before\n"
  let interrupt: () => void = () => undefined
  let alive = options.runnerAlive ?? true
  const deps: TerminalDeps = {
    repoRoot: options.repoRoot ?? "/dev/eido",
    exec: (command, args) => {
      expect(command).toBe("git")
      const answer = args.includes("status")
        ? (options.dirty ?? "")
        : (options.head ?? NEW)
      return Promise.resolve({
        code: answer === "none" ? 128 : 0,
        stdout: `${answer}\n`,
        stderr: "",
      })
    },
    now: () => now,
    sleep: (ms) => {
      now += ms
      runs.shift()?.(t)
      return Promise.resolve()
    },
    state: () => t.state,
    running: () => Promise.resolve(options.running),
    source: {
      fetchFromCheckout: () => Promise.resolve(options.inCheckout ?? true),
      isAncestor: () => Promise.resolve(options.older ?? false),
      updatable: () => Promise.resolve(options.updatable ?? true),
      names: () => Promise.resolve([]),
      file: () => Promise.resolve(undefined),
    },
    createJournal: (journal) => {
      if (options.raced === true) return false
      t.state = { ...t.state, journal }
      return true
    },
    startRunner: (fresh) => {
      started.push(fresh)
      log += "update: getting\n"
      return 77
    },
    alive: () => alive,
    askToStop: (pid) => stopped.push(pid),
    onInterrupt: (handler) => {
      interrupt = handler
    },
    log: {
      size: () => log.length,
      from: (offset) => log.slice(offset),
    },
    restartInstalled: () => {
      out.push("restarted")
      return Promise.resolve(0)
    },
    write: (text) => written.push(text),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }
  return {
    deps,
    t,
    out,
    err,
    written,
    started,
    stopped,
    interrupt: () => interrupt(),
    die: () => {
      alive = false
    },
    run: (...args: string[]) => terminalUpdate(args, deps),
  }
}
const ends =
  (end: UpdateLast) =>
  (t: { state: UpdateState }): void => {
    t.state = {
      ...t.state,
      journal: undefined,
      history: { ...EMPTY_HISTORY, last: end },
    }
  }

describe("pnpm stack:update", () => {
  it("writes what is to be installed, starts the runner and shows it to the end", async () => {
    const s = setUp({ running: OLD, runs: [() => undefined, ends(last())] })
    let journal: Journal | undefined
    const create = s.deps.createJournal
    s.deps.createJournal = (made) => {
      journal = made
      return create(made)
    }
    expect(await s.run()).toBe(0)
    expect(journal).toMatchObject({
      kind: "terminal",
      from: OLD,
      commit: NEW,
      checkout: "/dev/eido",
      phase: "getting",
    })
    expect(journal?.id).toMatch(/^[0-9a-f]{32}$/)
    expect(s.started).toEqual([true])
    expect(s.written.join("")).toBe("update: getting\n")
    expect(s.out.at(-1)).toBe("eido now runs bbbbbbb.")
  })

  it("names what is not committed as left out", async () => {
    const files = Array.from({ length: 12 }, (_, i) => ` M file${String(i)}`)
    const s = setUp({
      running: OLD,
      dirty: files.join("\n"),
      runs: [ends(last())],
    })
    expect(await s.run()).toBe(0)
    expect(s.out[0]).toContain("Not committed, so left out: M file0,")
    expect(s.out[0]).toContain("and 2 more")
  })

  it.each<[string, Parameters<typeof setUp>[0], string]>([
    ["not in git", { head: "none" }, "not a git checkout"],
    [
      "an installed version",
      { repoRoot: `/s/app/versions/${NEW}` },
      "from your checkout",
    ],
    [
      "without the version that runs",
      { running: OLD, inCheckout: false },
      "run git fetch first",
    ],
    ["git cannot read", { inCheckout: false }, "could not read this checkout"],
    ["too old to be tried", { updatable: false }, "from before eido could"],
    ["older than what runs", { running: OLD, older: true }, "--older"],
    ["another update got ahead of", { raced: true }, "at the same moment"],
  ])("refuses a checkout %s, and starts nothing", async (_, options, text) => {
    const s = setUp(options)
    expect(await s.run()).toBe(1)
    expect(s.err.join("\n")).toContain(text)
    expect(s.started).toEqual([])
  })

  it("goes to an older version only when it is told to", async () => {
    const s = setUp({ running: OLD, older: true, runs: [ends(last())] })
    expect(await s.run("--older")).toBe(0)
    for (const args of [["--force"], ["--older", "--older"]])
      expect(await s.run(...args)).toBe(2)
  })

  it("only starts eido again when it already has this commit", async () => {
    const s = setUp({ running: NEW, installed: NEW })
    expect(await s.run()).toBe(0)
    expect(s.out.at(-1)).toBe("restarted")
    expect(s.started).toEqual([])
  })

  it("says so when nothing can be gone back to", async () => {
    const s = setUp({
      runs: [
        ends(
          last({
            result: "nothing_changed",
            why: "database_failed",
            from: NEW,
          })
        ),
      ],
    })
    expect(await s.run()).toBe(1)
    expect(s.out[0]).toContain("not known which version")
    expect(s.err[0]).toContain("The databases are as they were")
  })

  it("leaves an update that runs alone, and finishes one that was cut off first", async () => {
    const busy = setUp()
    busy.t.state = { ...busy.t.state, running: true }
    expect(await busy.run()).toBe(1)
    expect(busy.err[0]).toContain("already")

    const journal: Journal = {
      format: 1,
      id: ID,
      kind: "app",
      commit: NEW,
      startedAt: 0,
      phase: "building",
      news: [],
    }
    const cut = setUp({
      journal,
      running: OLD,
      runs: [ends(last({ result: "nothing_changed" })), ends(last())],
    })
    expect(await cut.run()).toBe(0)
    expect(cut.started).toEqual([false, true])
  })

  it("has what an update that ended left behind removed before a new one", async () => {
    const left = setUp({
      running: OLD,
      runs: [(t) => (t.state = { ...t.state, leftover: false }), ends(last())],
    })
    left.t.state = { ...left.t.state, leftover: true }
    expect(await left.run()).toBe(0)
    expect(left.started).toEqual([false, true])

    const stubborn = setUp({ running: OLD, runs: [() => undefined] })
    stubborn.t.state = { ...stubborn.t.state, leftover: true }
    expect(await stubborn.run()).toBe(1)
    expect(stubborn.err.join()).toContain("still being cleaned up")
    expect(stubborn.started).toEqual([false])
  })

  it("gives the terminal back when the update waits for another try", async () => {
    const s = setUp({ running: OLD, runnerAlive: false })
    expect(await s.run()).toBe(1)
    expect(s.err.at(-1)).toContain("eido tries again by itself")
    // Not finished, so nothing new is begun either.
    s.started.length = 0
    expect(await s.run()).toBe(1)
    expect(s.started).toEqual([false])
  })

  it("stops on Ctrl-C only while nothing is replaced yet", async () => {
    const at =
      (phase: Journal["phase"]) =>
      (t: { state: UpdateState }): void => {
        if (t.state.journal !== undefined)
          t.state = { ...t.state, journal: { ...t.state.journal, phase } }
        s.interrupt()
      }
    const s = setUp({
      running: OLD,
      runs: [at("building"), at("trying"), ends(last())],
    })
    expect(await s.run()).toBe(0)
    expect(s.stopped).toEqual([77])
    expect(s.out.join("\n")).toContain("You can close this window")
  })
})

it.each<[Partial<UpdateLast>, string, number]>([
  [{ result: "nothing_changed", why: "disk_full" }, "the disk is full", 1],
  [{ result: "nothing_changed" }, "Nothing was changed. eido is as", 1],
  [
    { result: "went_back", why: "did_not_answer" },
    "eido runs aaaaaaa again, and nothing was lost",
    1,
  ],
  [
    { result: "went_back", why: "did_not_answer", lost: true },
    "while the new version ran was not kept",
    1,
  ],
  [{ result: "stuck", why: "unknown" }, "pnpm stack:doctor", 1],
])("says how it ended: %j", (change, text, code) => {
  const end = endingOf(last(change))
  expect(end.line).toContain(text)
  expect(end.code).toBe(code)
})
