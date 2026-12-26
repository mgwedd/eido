import { describe, expect, it } from "vitest"

import { EMPTY_HISTORY, formatHistory, type Found } from "./history.ts"
import { RETRY_MS } from "./journal.ts"
import { ANSWER_LIMIT_MS, whyOf, UpdateFailure } from "./run.ts"
import {
  createWorld,
  ID,
  NEW,
  OLD,
  type Cut,
  type World,
} from "./test-support.ts"

type Options = Parameters<typeof createWorld>[0]

async function update(options: Options = {}) {
  const world = createWorld(options)
  world.write(world.journal())
  const outcome = await world.go(true)
  return { world, outcome, last: world.history().last }
}

/** What has to hold whenever nothing is on its way any more. */
function expectWhole(world: World, context = ""): void {
  const { disk, memory, versions } = world
  expect(world.problems, context).toEqual([])
  expect(disk.journal, context).toBeUndefined()
  const running = memory.stack
  // Exactly one version is current, it is whole, it is the one that runs...
  expect(running, context).toBeDefined()
  if (disk.current !== undefined) {
    expect(disk.current, context).toBe(running)
    expect(disk.built.has(disk.current), context).toBe(true)
  }
  // ...the databases are the ones it knows...
  for (const name of Object.keys(disk.databases)) {
    const database = disk.databases[name]
    if (database === undefined) continue
    expect(database?.torn, context).toBe(false)
    expect(database?.schema, context).toBe(versions[running ?? ""]?.schema)
  }
  // ...and nothing that was there before, or promised since, is gone.
  expect(disk.databases["gate"]?.rows, context).toEqual([
    "approved before",
    ...world.promised,
  ])
  expect(disk.databases["core"]?.rows, context).toEqual(["mail"])
  // The copies go with the update: they hold what the owner may have deleted since.
  expect([...disk.copies.keys()], context).toEqual([])
}

describe("an update", () => {
  it("installs the new version, keeps the one before without its databases, and says so", async () => {
    const { world, outcome, last } = await update()
    expect(outcome).toBe("installed")
    expect(last).toMatchObject({ from: OLD, commit: NEW, result: "installed" })
    expect(last?.why).toBeUndefined()
    expect(world.disk.current).toBe(NEW)
    expect(world.history().kept).toEqual([
      { commit: OLD, at: expect.any(Number) as number },
    ])
    expect(world.disk.built).toEqual(new Set([OLD, NEW]))
    expectWhole(world)
  })

  it("writes each phase down before it does anything of it", async () => {
    const { world } = await update()
    expect(world.names).toEqual([
      "journal getting",
      "fetch",
      "add b",
      "journal building",
      "build b",
      "journal stopping",
      "unload agent",
      "stop",
      "load agent",
      "journal copying",
      "copy gate",
      "copy core",
      "journal trying",
      "trial",
      "stop",
      "stop",
      "journal starting",
      "unload agent",
      "current b",
      "start",
      "history",
      "forget copies",
      "repoint",
      "clean",
      "load agent",
      "journal removed",
    ])
  })

  it.each<[string, Options, string]>([
    [
      "the commit is not offered any more",
      { withdrawn: Promise.resolve("not_on_main") },
      "download_failed",
    ],
    ["it cannot be fetched", { fetchFails: true }, "download_failed"],
    ["the disk is nearly full", { diskFull: true }, "disk_full"],
    ["it cannot be tried", { updatable: false }, "build_failed"],
    [
      "its build fails",
      { versions: { [NEW]: { schema: 2, builds: "fails" } } },
      "build_failed",
    ],
    [
      "the disk fills while it is built",
      { versions: { [NEW]: { schema: 2, builds: "disk_full" } } },
      "disk_full",
    ],
    [
      "its checks before a start fail",
      { versions: { [NEW]: { schema: 2, checks: "no Tailscale" } } },
      "did_not_start",
    ],
  ])("changes nothing and stops nothing when %s", async (_, options, why) => {
    const { world, outcome, last } = await update(options)
    expect(outcome).toBe("nothing_changed")
    expect(last).toMatchObject({ result: "nothing_changed", why })
    expect(world.names).not.toContain("stop")
    expect(world.disk.built).toEqual(new Set([OLD]))
    expect(world.disk.partial).toEqual(new Set())
    expectWhole(world)
  })

  it("keeps the reason a commit was withdrawn, for the card", async () => {
    const { world } = await update({
      withdrawn: Promise.resolve("checks_failed"),
    })
    expect(world.history().lookProblem).toBe("checks_failed")
  })

  it("stops when it is asked to while it still only builds", async () => {
    const world = createWorld()
    world.write(world.journal())
    world.aborter.abort()
    expect(await world.go(true)).toBe("nothing_changed")
    expect(world.names).not.toContain("stop")
    expect(world.history().last?.why).toBe("stopped")
    expectWhole(world)
  })

  it.each<[string, Options, string]>([
    [
      "its migration fails",
      { versions: { [NEW]: { schema: 2, migrates: "fails" } } },
      "database_failed",
    ],
    [
      "its trial never answers",
      { versions: { [NEW]: { schema: 2, migrates: "hangs" } } },
      "did_not_answer",
    ],
    [
      "it does not answer once it is live",
      { versions: { [NEW]: { schema: 2, live: "silent" } } },
      "did_not_answer",
    ],
    [
      "its gate cannot verify the checkpoint",
      { versions: { [NEW]: { schema: 2, live: "unverified" } } },
      "did_not_answer",
    ],
    ["the disk fills while copying", { copyFails: "disk_full" }, "disk_full"],
  ])("goes back when %s", async (_, options, why) => {
    const { world, outcome, last } = await update(options)
    expect(outcome).toBe("went_back")
    expect(last).toMatchObject({ result: "went_back", why, from: OLD })
    expect(world.memory.stack).toBe(OLD)
    expect(world.disk.built).toEqual(new Set([OLD]))
    expectWhole(world)
  })

  it("remembers the version it went back from until a newer one is in", async () => {
    const bad: Options = {
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
    }
    const world = createWorld(bad)
    const found: Found = {
      from: OLD,
      commit: NEW,
      news: [],
      details: [],
      more: 0,
      databaseChanges: true,
      macSteps: [],
      testsNotRun: [],
    }
    world.disk.history = formatHistory({ ...EMPTY_HISTORY, found })
    world.write(world.journal())
    expect(await world.go(true)).toBe("went_back")
    expect(world.history()).toMatchObject({ wentBack: NEW, found })
    // Asked for again, it is held back again when it fails again.
    world.disk.history = formatHistory({ ...world.history(), again: true })
    world.write(world.journal({ id: "2".repeat(32) }))
    expect(await world.go(true)).toBe("went_back")
    expect(world.history()).toMatchObject({ wentBack: NEW })
    expect(world.history().again).toBeUndefined()
    world.versions[NEW] = { schema: 2 }
    world.write(world.journal({ id: "1".repeat(32) }))
    expect(await world.go(true)).toBe("installed")
    expect(world.history().wentBack).toBeUndefined()
    expect(world.history().found).toBeUndefined()
  })

  it("goes back at once when a part of the new version dies as soon as it is live", async () => {
    const world = createWorld({
      versions: { [NEW]: { schema: 2, live: "crashes" } },
    })
    world.write(world.journal())
    const before = world.mac.now()
    expect(await world.go(true)).toBe("went_back")
    expect(world.history().last?.why).toBe("did_not_start")
    expect(world.mac.now() - before).toBeLessThan(5_000)
    expect(world.said.join("\n")).toContain("gate stopped right after")
    expectWhole(world)
  })

  it.each<[string, Options]>([
    ["journal going-back", {}],
    ["restore gate", {}],
    // The first one is back by then, and is put back once more.
    ["restore core", {}],
    ["current a", {}],
  ])(
    "goes back at once when the new version fills the disk at the step %j, by giving up that version first",
    async (at, options) => {
      const { world, outcome } = await update({
        ...options,
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
        full: { with: 2, at },
      })
      expect(outcome).toBe("went_back")
      expect(world.names.filter((name) => name === at).length).toBeGreaterThan(
        1
      )
      expect(world.names.lastIndexOf(at)).toBeGreaterThan(
        world.names.indexOf("remove version")
      )
      expect(world.disk.built).toEqual(new Set([OLD]))
      expectWhole(world)
    }
  )

  it.each<[string, Options]>([
    ["its web packages are gone", {}],
    [
      "its schema did not change either",
      { versions: { [NEW]: { schema: 1, live: "silent" } } },
    ],
    [
      "the new one was live already",
      { versions: { [NEW]: { schema: 2, live: "silent" } } },
    ],
  ])(
    "makes the version before again when it lost files while it ran and %s",
    async (_, options) => {
      const { world, outcome } = await update({
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
        ...options,
        spoiled: true,
      })
      // Only once it is needed: until then the new one may well work.
      expect(world.names.indexOf("build a")).toBeGreaterThan(
        world.names.indexOf("journal going-back")
      )
      expect(outcome).toBe("went_back")
      expectWhole(world)
    }
  )

  it("keeps the new version, and gives up the one that cannot start, when there is no room to begin going back", async () => {
    const world = createWorld({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      spoiled: true,
    })
    const { write } = world.mac.journal
    let full = 1
    world.mac.journal.write = (journal) => {
      if (journal.phase === "going-back" && full-- > 0)
        throw Object.assign(new Error("full"), { code: "ENOSPC" })
      write(journal)
    }
    world.write(world.journal())
    expect(await world.go(true)).toBe("went_back")
    const back = world.names.slice(world.names.indexOf("trial"))
    expect(back.indexOf("current b")).toBeLessThan(
      back.indexOf("remove version")
    )
    expectWhole(world)
  })

  it("puts nothing back while somebody still has a database open, and does once they are done", async () => {
    const world = createWorld({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      openFor: 60,
    })
    world.write(world.journal())
    expect(await world.go(true)).toBe("waiting")
    expect(world.said.join("\n")).toContain("the databases, by pid 7")
    expect(world.names).not.toContain("restore gate")
    expect(world.memory.stack).toBeUndefined()
    await world.settle()
    expect(world.history().last?.result).toBe("went_back")
    expectWhole(world)
  })

  it("looks again for parts of eido that were only just starting before it puts anything back", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      openFor: 1,
    })
    expect(outcome).toBe("went_back")
    const back = world.names.slice(world.names.indexOf("journal going-back"))
    expect(back.filter((name) => name === "stop")).toHaveLength(2)
    expectWhole(world)
  })

  it("loads the login agent after all when launchd refused it at first", async () => {
    const { world, outcome } = await update({ refusesAgent: 1 })
    expect(outcome).toBe("installed")
    expect(world.memory.agentLoaded).toBe(true)
  })

  it("says so when going back drops what the owner did in core alone, and not otherwise", async () => {
    const { last } = await update({
      versions: { [NEW]: { schema: 2, live: "asks then silent" } },
    })
    expect(last).toMatchObject({ result: "went_back", lost: true })
    for (const version of [
      { schema: 2, live: "silent" },
      // The version before reads the same databases on, with all that is in them.
      { schema: 1, live: "asks then silent" },
    ] as const) {
      const { last: other } = await update({ versions: { [NEW]: version } })
      expect(other?.result).toBe("went_back")
      expect(other).not.toHaveProperty("lost")
    }
  })

  it("does not call a version bad that never came to its trial", async () => {
    const { world, outcome } = await update({ copyFails: "disk_full" })
    expect(outcome).toBe("went_back")
    expect(world.history().wentBack).toBeUndefined()
  })

  it("holds a version back that left this Mac without one that answers, too", async () => {
    const { world, outcome } = await update({
      versions: {
        [OLD]: { schema: 1, live: "silent" },
        [NEW]: { schema: 2, migrates: "fails" },
      },
    })
    expect(outcome).toBe("stuck")
    expect(world.disk.current).toBe(OLD)
    expect(world.history().wentBack).toBe(NEW)
  })

  it("waits and starts nothing when the disk stays full without the new version too", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      full: { with: 1, at: "restore core" },
    })
    expect(outcome).toBe("waiting")
    expect(world.disk.built).toEqual(new Set([OLD]))
    expect(world.memory.stack).toBeUndefined()
    expect(world.turn()).toBe("wait")
  })

  it("makes room before it starts the version before on a disk that is full", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      full: { with: 2, at: "boot" },
    })
    expect(outcome).toBe("went_back")
    expect(world.memory.stack).toBe(OLD)
    expect(world.disk.built).toEqual(new Set([OLD]))
    expectWhole(world)
  })

  it("keeps a version that works when its end cannot be written down yet", async () => {
    const world = createWorld()
    world.write(world.journal())
    const { write } = world.mac.history
    world.mac.history.write = () => {
      throw Object.assign(new Error("full"), { code: "ENOSPC" })
    }
    await expect(world.go(true)).rejects.toThrow("full")
    expect(world.memory.stack).toBe(NEW)
    world.mac.history.write = write
    await world.settle()
    expect(world.history().last?.result).toBe("installed")
    expectWhole(world)
  })

  it("stops when the owner stops eido while it is built, and leaves eido stopped", async () => {
    const { world, outcome, last } = await update({ stopped: "meanwhile" })
    expect(outcome).toBe("nothing_changed")
    expect(last?.why).toBe("stopped")
    expect(world.names).not.toContain("trial")
    expect(world.memory.stack).toBeUndefined()
    expect(world.disk.current).toBe(OLD)
    expect(world.disk.built).toEqual(new Set([OLD]))
  })

  it("goes through when eido was stopped before the update was asked for", async () => {
    const { world, outcome } = await update({ stopped: "before" })
    expect(outcome).toBe("installed")
    expectWhole(world)
  })

  it("copies a database that only the new version knows, so it is gone again after going back", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 2, live: "silent", third: true } },
    })
    expect(outcome).toBe("went_back")
    expect(world.names).toContain("restore third")
    expect(world.disk.databases["third"]).toBeUndefined()
    expectWhole(world)
  })

  it("does not put the databases back when the new version left the schema alone", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 1, live: "records then silent" } },
    })
    expect(outcome).toBe("went_back")
    expect(world.names.filter((name) => name.startsWith("restore"))).toEqual([])
    expect(world.promised).toEqual(["approved in b"])
    expectWhole(world)
  })

  it("stays, and says it is stuck, when only the new version can read what was approved since", async () => {
    const { world, outcome, last } = await update({
      versions: { [NEW]: { schema: 2, live: "records then silent" } },
    })
    expect(outcome).toBe("stuck")
    expect(last).toMatchObject({ result: "stuck", why: "did_not_answer" })
    expect(world.disk.current).toBe(NEW)
    expect(world.memory.agentLoaded).toBe(true)
    // Started twice, so it wrote twice, and both are there.
    expect(world.disk.databases["gate"]?.rows).toEqual([
      "approved before",
      "approved in b",
      "approved in b",
    ])
    expect(world.history().kept).toMatchObject([{ commit: OLD, backup: ID }])
    // Whoever repairs this may need them.
    expect([...world.disk.copies.keys()]).toEqual([`${ID}/gate`, `${ID}/core`])
    expect(world.disk.built).toEqual(new Set([OLD, NEW]))
  })

  it("stays also when the owner took something out of sight in core, which would come back", async () => {
    const { world, outcome } = await update({
      versions: { [NEW]: { schema: 2, live: "hides then silent" } },
    })
    expect(outcome).toBe("stuck")
    expect(world.disk.current).toBe(NEW)
    expect(world.names.filter((name) => name.startsWith("restore"))).toEqual([])
    expect(world.disk.databases["core"]?.hidden).toBeGreaterThan(0)
    // With the schema as it was nothing has to be put back, so nothing comes back.
    const same = await update({
      versions: { [NEW]: { schema: 1, live: "hides then silent" } },
    })
    expect(same.outcome).toBe("went_back")
    expect(same.world.disk.databases["core"]?.hidden).toBe(1)
    expectWhole(same.world)
  })

  it("removes the databases a trial made on a Mac that had none", async () => {
    const { world, outcome } = await update({
      databases: false,
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
    })
    expect(outcome).toBe("went_back")
    // The version before made its own again when it started.
    expect(world.problems).toEqual([])
    expect(world.disk.databases["gate"]).toMatchObject({ schema: 1, rows: [] })
  })

  it("leaves nothing running when nothing ran and it is not known what did", async () => {
    const { world, outcome } = await update({
      layout: "checkout",
      from: undefined,
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
    })
    expect(outcome).toBe("nothing_changed")
    expect(world.memory.stack).toBeUndefined()
    expect(world.disk.current).toBeUndefined()
    expect(world.disk.databases["gate"]).toMatchObject({
      schema: 1,
      torn: false,
    })
  })
})

describe("the first update, from a checkout", () => {
  it("makes the way back before it stops anything", async () => {
    const { world, outcome } = await update({ layout: "checkout" })
    expect(outcome).toBe("installed")
    expect(world.names.indexOf("build a")).toBeLessThan(
      world.names.indexOf("stop")
    )
    expect(world.disk.agent).toBe("installed")
    expectWhole(world)
  })

  it("goes back to the version before in a directory of its own", async () => {
    const { world, outcome } = await update({
      layout: "checkout",
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
    })
    expect(outcome).toBe("went_back")
    expect(world.disk.current).toBe(OLD)
    expect(world.disk.agent).toBe("installed")
    expectWhole(world)
  })

  it("stops nothing when the version before cannot be made ready", async () => {
    const { world, outcome } = await update({
      layout: "checkout",
      versions: { [OLD]: { schema: 1, builds: "fails" } },
    })
    expect(outcome).toBe("nothing_changed")
    expect(world.names).not.toContain("stop")
    expect(world.memory.stack).toBe(OLD)
    expectWhole(world)
  })

  it("waits, starts nothing and tries again when the version before cannot be made again", async () => {
    const world = createWorld({
      spoiled: true,
      versions: {
        [OLD]: { schema: 1, builds: "fails" },
        [NEW]: { schema: 2, migrates: "fails" },
      },
    })
    world.write(world.journal())
    expect(await world.go(true)).toBe("waiting")
    expect(world.history().last).toMatchObject({ result: "stuck" })
    expect(world.memory.stack).toBeUndefined()
    expect(world.memory.agentLoaded).toBe(true)
    expect(world.turn()).toBe("wait")
    world.advance(RETRY_MS[0] ?? 0)
    expect(world.turn()).toBe("recover")
    world.versions[OLD] = { schema: 1 }
    expect(await world.go(false)).toBe("went_back")
    expectWhole(world)
  })
})

describe("a Mac that sleeps", () => {
  const HOURS = 5 * 60 * 60_000
  it("does not take hours of sleep for a version that does not answer", async () => {
    const world = createWorld({ sleepsFor: HOURS })
    world.write(world.journal())
    let asked = 0
    const answers = world.mac.answers
    world.mac.answers = async (commit, verified) =>
      ++asked > 3 && (await answers(commit, verified))
    let busy = 0
    const ports = world.mac.portsInUse
    world.mac.portsInUse = async () =>
      ++busy < 3 ? ["port 3000"] : await ports()
    expect(await world.go(true)).toBe("installed")
    expect(asked).toBeGreaterThan(3)
    expect(ANSWER_LIMIT_MS).toBeLessThan(HOURS)
    expectWhole(world)
  })
})

describe("a journal that has nothing left to do", () => {
  it("does nothing without one, or while another runner holds the lock", async () => {
    const world = createWorld()
    expect(await world.go(true)).toBeUndefined()
    world.write(world.journal())
    world.memory.locked = true
    expect(await world.go(true)).toBeUndefined()
    expect(world.names).toEqual([])
  })

  it("goes on when ports stay in use, once it is going back", async () => {
    const world = createWorld()
    world.write(world.journal())
    world.mac.portsInUse = () => Promise.resolve(["port 3000 (web)"])
    expect(await world.go(true)).toBe("went_back")
    expect(world.said.join("\n")).toContain("port 3000 (web)")
    expectWhole(world)
  })

  it("tries again after a restore that failed, and starts nothing in between", async () => {
    const world = createWorld({
      versions: { [NEW]: { schema: 2, migrates: "fails" } },
      restoreFails: 1,
    })
    world.write(world.journal())
    expect(await world.go(true)).toBe("waiting")
    expect(world.memory.stack).toBeUndefined()
    await world.settle()
    expect(world.history().last?.result).toBe("went_back")
    expectWhole(world)
  })
})

describe("the login agent during an update", () => {
  // It is what goes on when the runner and its parent are gone and nobody is at the Mac.
  it.each<[string, Options]>([
    ["that works", {}],
    [
      "that goes back after its trial",
      { versions: { [NEW]: { schema: 2, migrates: "fails" } } },
    ],
    [
      "that goes back once live",
      { versions: { [NEW]: { schema: 2, live: "silent" } } },
    ],
    [
      "that makes the version before again",
      {
        spoiled: true,
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
      },
    ],
  ])("waits, loaded, in every step of one %s that takes long", async (_, o) => {
    const { world: whole } = await update(o)
    const long = /^(copy|trial|restore|add|build|remove)/
    const steps = whole.names.flatMap((name, at) =>
      long.test(name) ? [{ name, at }] : []
    )
    expect(steps.length).toBeGreaterThan(4)
    for (const { name, at } of steps) {
      const world = createWorld(o)
      world.write(world.journal())
      world.cutAt({ at, when: "after", how: "kill" })
      expect(await world.go(true), name).toBe("killed")
      expect(world.memory.agentLoaded, name).toBe(true)
      world.cutAt(undefined)
      await world.settle()
      expectWhole(world, `cut after ${name}`)
    }
  })
})

describe("a cut at any step", () => {
  const SCENES: [string, Options, readonly string[]][] = [
    ["a good version", {}, ["installed", "went_back", "nothing_changed"]],
    [
      "a version the owner uses at once",
      {
        versions: {
          [OLD]: { schema: 1, live: "records" },
          [NEW]: { schema: 2, live: "records" },
        },
      },
      ["installed", "went_back", "nothing_changed"],
    ],
    [
      "a bad migration, with the version before used at once",
      {
        versions: {
          [OLD]: { schema: 1, live: "records" },
          [NEW]: { schema: 2, migrates: "fails" },
        },
      },
      ["went_back", "nothing_changed"],
    ],
    [
      "a good version without a login agent",
      { agent: false },
      ["installed", "went_back", "nothing_changed"],
    ],
    [
      "a bad migration",
      { versions: { [NEW]: { schema: 2, migrates: "fails" } } },
      ["went_back", "nothing_changed"],
    ],
    [
      "a version that is silent once live",
      { versions: { [NEW]: { schema: 2, live: "silent" } } },
      ["went_back", "nothing_changed"],
    ],
    [
      "a silent version with no new schema",
      { versions: { [NEW]: { schema: 1, live: "records then silent" } } },
      ["went_back", "nothing_changed"],
    ],
    [
      "the first update",
      { layout: "checkout" },
      ["installed", "went_back", "nothing_changed"],
    ],
    [
      "a first update that goes back",
      {
        layout: "checkout",
        versions: {
          [OLD]: { schema: 1, unaware: true },
          [NEW]: { schema: 2, migrates: "fails" },
        },
      },
      ["went_back", "nothing_changed"],
    ],
    [
      "an update from a version that knows nothing of updates",
      {
        versions: {
          [OLD]: { schema: 1, unaware: true },
          [NEW]: { schema: 2, live: "silent" },
        },
      },
      ["went_back", "nothing_changed"],
    ],
    [
      "a way back to a version whose web settings changed since",
      {
        settingsChanged: true,
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
      },
      ["went_back", "nothing_changed"],
    ],
    [
      "a way back to a version that lost files while it ran",
      {
        spoiled: true,
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
      },
      ["went_back", "nothing_changed"],
    ],
    [
      "a silent version, with a third database",
      { third: true, versions: { [NEW]: { schema: 2, live: "silent" } } },
      ["went_back", "nothing_changed"],
    ],
    [
      "a good version that brings a third database",
      { versions: { [NEW]: { schema: 2, third: true } } },
      ["installed", "went_back", "nothing_changed"],
    ],
    [
      "a version that crashes once live",
      { versions: { [NEW]: { schema: 2, live: "crashes" } } },
      ["went_back", "nothing_changed"],
    ],
    [
      "a bad migration on a disk that the new version filled",
      {
        versions: { [NEW]: { schema: 2, migrates: "fails" } },
        full: { with: 2, at: "restore core" },
      },
      ["went_back", "nothing_changed"],
    ],
  ]
  const WHEN = ["before", "during", "after"] as const
  const HOW = ["power", "kill"] as const

  /** What the Mac does after a cut: start again after a power cut, or the runner's parent goes on. */
  function wake(world: World, how: Cut["how"]): void {
    if (how === "power") world.powerOn()
  }

  async function steps(options: Options): Promise<number> {
    const { world } = await update(options)
    return world.names.length
  }

  /**
   * The first step to cut at. A version that lost files cannot start again after a power cut, with
   * or without an update; from the moment it is stopped for one, the update has to see to that.
   */
  async function begins(options: Options): Promise<number> {
    if (options?.spoiled !== true) return 0
    return (await update(options)).world.names.indexOf("journal stopping") + 1
  }

  it.each(SCENES)(
    "%s ends whole, wherever it is cut off",
    async (_, options, results) => {
      const total = await steps(options)
      expect(total).toBeGreaterThan(5)
      for (let at = await begins(options); at < total; at++)
        for (const when of WHEN)
          for (const how of HOW) {
            const context = `cut ${when} step ${String(at)} by ${how}`
            const world = createWorld(options)
            world.write(world.journal())
            world.cutAt({ at, when, how })
            expect(await world.go(true), context).toBe("killed")
            world.cutAt(undefined)
            wake(world, how)
            await world.settle()
            // Without a login agent nothing starts eido after a restart; the owner does.
            if (world.memory.stack === undefined && options?.agent === false) {
              world.memory.agentLoaded = true
              await world.settle()
            }
            expectWhole(world, context)
            const last = world.history().last
            expect(results, context).toContain(last?.result)
            if (last?.result === "installed")
              expect(world.memory.stack, context).toBe(NEW)
            else expect(world.memory.stack, context).toBe(OLD)
          }
    }
  )

  it.each(SCENES)(
    "%s ends whole when the way back or forward is cut off again",
    async (_, options) => {
      const total = await steps(options)
      for (let first = await begins(options); first < total; first++)
        for (let second = 0; second < 14; second++)
          for (const when of WHEN) {
            const how = HOW[(first + second) % 2] ?? "power"
            const context = `cut ${when} at ${String(first)}, then at ${String(second)} by ${how}`
            const world = createWorld(options)
            world.write(world.journal())
            world.cutAt({ at: first, when, how })
            await world.go(true)
            wake(world, how)
            world.advance(31_000)
            world.cutAt({ at: second, when, how })
            await world.go(false)
            world.cutAt(undefined)
            wake(world, how)
            await world.settle()
            if (world.memory.stack === undefined && options?.agent === false) {
              world.memory.agentLoaded = true
              await world.settle()
            }
            expectWhole(world, context)
          }
    }
  )

  it("goes on forward from where the trial had passed, not back", async () => {
    const { world: whole } = await update()
    const passed = whole.names.indexOf("journal starting")
    for (let at = passed; at < whole.names.length; at++)
      for (const when of at === passed ? (["after"] as const) : WHEN)
        for (const how of HOW) {
          const world = createWorld()
          world.write(world.journal())
          world.cutAt({ at, when, how })
          await world.go(true)
          world.cutAt(undefined)
          wake(world, how)
          await world.settle()
          const context = `cut ${when} step ${String(at)} by ${how}`
          expect(world.history().last?.result, context).toBe("installed")
          expectWhole(world, context)
        }
  })

  it("finishes what is left after the end is written, wherever that is cut off", async () => {
    for (const [name, options] of SCENES) {
      const { world: whole } = await update(options)
      const ended = whole.names.lastIndexOf("history")
      expect(whole.names.slice(ended + 1), name).toContain("forget copies")
      for (let at = ended; at < whole.names.length; at++)
        for (const when of at === ended ? (["after"] as const) : WHEN)
          for (const how of HOW) {
            const context = `${name}: cut ${when} ${whole.names[at] ?? ""} by ${how}`
            const world = createWorld(options)
            world.write(world.journal())
            world.cutAt({ at, when, how })
            expect(await world.go(true), context).toBe("killed")
            const { last } = world.history()
            world.cutAt(undefined)
            // eido may start at once; only the tidying is left.
            expect(world.turn(), context).toBe("go")
            wake(world, how)
            await world.settle()
            if (world.memory.stack === undefined && options?.agent === false) {
              world.memory.agentLoaded = true
              await world.settle()
            }
            expectWhole(world, context)
            expect(world.history().last, context).toEqual(last)
            const tidying = world.names.slice(
              world.names.lastIndexOf("history")
            )
            expect(tidying, context).toContain("clean")
          }
    }
  })

  it("never loses what was approved after the new version went live", async () => {
    const options: Options = {
      versions: { [NEW]: { schema: 2, live: "records then silent" } },
    }
    const total = await steps(options)
    for (let at = 0; at < total; at++)
      for (const when of WHEN)
        for (const how of HOW) {
          const context = `cut ${when} step ${String(at)} by ${how}`
          const world = createWorld(options)
          world.write(world.journal())
          world.cutAt({ at, when, how })
          await world.go(true)
          world.cutAt(undefined)
          wake(world, how)
          await world.settle()
          expect(world.problems, context).toEqual([])
          expect(world.disk.databases["gate"]?.rows, context).toEqual([
            "approved before",
            ...world.promised,
          ])
          expect(world.disk.databases["gate"]?.schema, context).toBe(
            world.versions[world.memory.stack ?? ""]?.schema
          )
        }
  })
})

describe("whyOf", () => {
  it("knows a full disk however it is reported, and calls the rest unknown", () => {
    expect(whyOf(new UpdateFailure("build_failed", "x"))).toBe("build_failed")
    expect(whyOf(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(
      "disk_full"
    )
    expect(whyOf(new Error("database or disk is full"))).toBe("disk_full")
    expect(whyOf(new Error("anything"))).toBe("unknown")
    expect(whyOf("text")).toBe("unknown")
  })
})
