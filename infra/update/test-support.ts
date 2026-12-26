// A Mac in memory for the update's tests. Everything an update does goes through one counter, so a
// test can cut the power, or kill the runner, before, in the middle of or after any single step,
// and then let the Mac start again the way launchd would: from what is on the disk alone.
import { basename, resolve } from "node:path"

import { EMPTY_HISTORY, formatHistory, parseHistory } from "./history.ts"
import {
  formatJournal,
  parseJournal,
  turnOf,
  type DatabaseState,
  type Journal,
  type Why,
} from "./journal.ts"
import { createRun, UpdateFailure, type Mac, type Outcome } from "./run.ts"

export const OLD = "a".repeat(40)
export const NEW = "b".repeat(40)
export const ID = "0".repeat(32)

/** What makes a step end the run: the process is gone, whatever it was doing. */
export class Killed extends Error {}

/**
 * power: every process dies, and at the next login launchd loads the agent. kill: only the runner
 * dies; everything it started or stopped stays as it is, and its parent starts it again.
 */
export type Cut = {
  at: number
  when: "before" | "during" | "after"
  how: "power" | "kill"
}

export type Version = {
  /** The schema its code brings the databases to. */
  schema: number
  migrates?: "fails" | "hangs"
  /**
   * Its trial passes, and the live one does this. `records`: the owner approves something at once.
   * `hides`: the owner takes something out of sight, which only core knows. `asks`: they ask
   * something, which is written down there too.
   */
  live?:
    | "records"
    | "silent"
    | "records then silent"
    | "hides then silent"
    | "asks then silent"
    | "unverified"
    | "crashes"
  /** It has a database that the version before does not know. */
  third?: true
  builds?: "fails" | "disk_full"
  checks?: string
  /** From before updates of this kind: started at login, it does not look at the journal. */
  unaware?: true
}

type Database = {
  schema: number
  rows: string[]
  /** The gate's audit log: "start" is a row every live start writes. */
  log: string[]
  /** How many things the owner took out of sight in core. */
  hidden: number
  /** How many things they did there besides. */
  did: number
  /** Only half written: nothing may run on it. */
  torn: boolean
}

export type World = ReturnType<typeof createWorld>

export function createWorld(
  options: {
    versions?: Record<string, Version>
    /** `checkout`: today's layout, where nothing is in `app/` and the plist names the checkout. */
    layout?: "installed" | "checkout"
    agent?: boolean
    databases?: boolean
    from?: string | undefined
    withdrawn?: ReturnType<Mac["withdrawn"]>
    fetchFails?: boolean
    diskFull?: boolean
    copyFails?: "disk_full"
    restoreFails?: number
    /** Each sleep takes this long on the wall: a Mac whose lid is closed. */
    sleepsFor?: number
    updatable?: boolean
    /** The version that runs updates knows a third database, next to the two others. */
    third?: true
    /** The web settings changed since the version that runs was built. */
    settingsChanged?: true
    /** The version that runs lost files it needs to start again. */
    spoiled?: true
    /** For this many looks somebody else has the databases open. */
    openFor?: number
    /** launchd does not take the login agent back this many times. */
    refusesAgent?: number
    /** Eido was stopped by its owner before the update, or while it was built. */
    stopped?: "before" | "meanwhile"
    /** While this many versions take up the disk, the step has no room. */
    full?: { with: number; at: string }
  } = {}
) {
  const versions: Record<string, Version> = {
    [OLD]: { schema: 1 },
    [NEW]: { schema: 2 },
    ...options.versions,
  }
  const layout = options.layout ?? "installed"
  const agentInstalled = options.agent ?? true
  const from = "from" in options ? options.from : OLD
  const fresh = (rows: string[]): Database => ({
    schema: 1,
    rows,
    log: [...rows],
    hidden: 0,
    did: 0,
    torn: false,
  })
  const disk = {
    journal: undefined as string | undefined,
    history: undefined as string | undefined,
    current: layout === "installed" ? OLD : (undefined as string | undefined),
    built: new Set<string>(layout === "installed" ? [OLD] : []),
    partial: new Set<string>(),
    /** Built to its end, and something a start needs is gone since. */
    spoiled: new Set<string>(options.spoiled === true ? [OLD] : []),
    /** Built to its end, but with other web settings than now. */
    stale: new Set<string>(options.settingsChanged === true ? [OLD] : []),
    databases: (options.databases === false
      ? {}
      : {
          gate: fresh(["approved before"]),
          core: fresh(["mail"]),
          ...(options.third === true ? { third: fresh(["key"]) } : {}),
        }) as Record<string, Database | undefined>,
    copies: new Map<string, Database>(),
    agent: agentInstalled ? layout : undefined,
  }
  /** What runs in memory; a power cut empties it. */
  const memory = {
    /** The version whose gate, core and web run. */
    stack: from,
    trial: undefined as string | undefined,
    agentLoaded: agentInstalled,
    locked: false,
    /** Only the gate came up: a start leaves such a stack as it is. */
    half: false,
    /** A part that was started and died. */
    dead: undefined as string | undefined,
    stoppedByOwner: options.stopped === "before",
  }
  const counts = { effects: 0 }
  const said: string[] = []
  const names: string[] = []
  /** Rows a live version wrote after it went live; none of them may ever be lost. */
  const promised: string[] = []
  const problems: string[] = []
  let now = 1_000_000
  let bootedAt = 0
  let cut: Cut | undefined
  let dead = false
  let opens = options.openFor ?? 0
  let refusals = options.refusesAgent ?? 0
  let restoresToFail = options.restoreFails ?? 0
  const aborter = new AbortController()

  const fullAt = (name: string): boolean =>
    options.full?.at === name &&
    disk.built.size + disk.partial.size >= options.full.with

  /** One step: `half` is what is on the disk when the power goes in the middle of it. */
  function step<T>(name: string, act: () => T, half?: () => void): T {
    const index = counts.effects++
    names.push(name)
    const here = cut !== undefined && cut.at === index ? cut.when : undefined
    // A dead process does nothing more, whatever its code would have caught.
    if (dead) throw new Killed(name)
    dead = here !== undefined
    if (here === "during") half?.()
    if (here === "before" || here === "during") throw new Killed(name)
    if (fullAt(name)) throw Object.assign(new Error("full"), { code: "ENOSPC" })
    const result = act()
    if (here === "after") throw new Killed(name)
    return result
  }

  /** The databases a version opens. */
  const opened = (version: Version | undefined): string[] => [
    "gate",
    "core",
    ...(options.third === true || version?.third === true ? ["third"] : []),
  ]
  // As this platform writes a path, since the journal takes no other.
  const pathOf = (name: string): string => resolve("/", `${name}.db`)
  const nameOf = (path: string): string => basename(path, ".db")
  const clone = (database: Database): Database => ({
    ...database,
    rows: [...database.rows],
    log: [...database.log],
  })

  /** Starts gate, core and web of a version on the databases as they are. */
  function run(commit: string, trial: boolean): Why | undefined {
    const version = versions[commit]
    if (version === undefined) throw new Error(`no version ${commit}`)
    if (disk.spoiled.has(commit)) return "did_not_start"
    for (const name of opened(version)) {
      const database = disk.databases[name]
      if (database?.torn === true)
        problems.push(`${commit.slice(0, 1)} ran on a torn ${name} database`)
      if ((database?.schema ?? 0) > version.schema) {
        problems.push(
          `${commit.slice(0, 1)} ran on a ${name} database from a newer version`
        )
      }
      disk.databases[name] = {
        schema: Math.max(version.schema, database?.schema ?? 0),
        rows: database?.rows ?? [],
        log: database?.log ?? [],
        hidden: database?.hidden ?? 0,
        did: database?.did ?? 0,
        torn: version.migrates !== undefined,
      }
      if (version.migrates === "fails") return "database_failed"
      if (version.migrates === "hangs") return "did_not_answer"
    }
    if (trial) memory.trial = commit
    else if (version.live === "crashes") memory.dead = "gate"
    else memory.stack = commit
    if (!trial) disk.databases["gate"]?.log.push("start")
    if (!trial && version.live?.startsWith("records") === true) {
      const row = `approved in ${commit.slice(0, 1)}`
      disk.databases["gate"]?.rows.push(row)
      disk.databases["gate"]?.log.push(row)
      promised.push(row)
    }
    if (
      !trial &&
      version.live === "hides then silent" &&
      disk.databases["core"]
    )
      disk.databases["core"].hidden++
    if (!trial && version.live === "asks then silent" && disk.databases["core"])
      disk.databases["core"].did++
    return undefined
  }

  const turn = () => {
    const history = parseHistory(disk.history)
    return turnOf({
      journal:
        disk.journal === undefined ? undefined : parseJournal(disk.journal),
      ended: history.ended,
      current: disk.current,
      running: memory.locked,
      now,
    })
  }

  /** `stack boot`, by the supervisor or the runner: starts nothing when an update says so. */
  function boot(): void {
    // The plist names `current`, or the checkout the update was started from, which is new code.
    const unaware =
      disk.agent === "installed" &&
      disk.current !== undefined &&
      versions[disk.current]?.unaware === true
    if (memory.stack !== undefined || memory.half || fullAt("boot")) return
    if (turn() !== "go" && !unaware) return
    const commit = disk.current ?? from
    if (commit !== undefined) run(commit, false)
  }

  const mac: Mac = {
    now: () => now,
    sleep: (ms) => {
      now += options.sleepsFor ?? ms
      return Promise.resolve()
    },
    bootedAt: () => bootedAt,
    signal: aborter.signal,
    out: (line) => said.push(line),
    lock: () => {
      if (memory.locked) return undefined
      memory.locked = true
      return () => {
        memory.locked = false
      }
    },
    keepAwake: () => undefined,
    journal: {
      read: () => disk.journal,
      write: (journal) =>
        step(`journal ${journal.phase}`, () => {
          disk.journal = formatJournal(journal)
        }),
      remove: () =>
        step("journal removed", () => {
          disk.journal = undefined
        }),
    },
    history: {
      read: () => disk.history,
      write: (history) =>
        step("history", () => {
          disk.history = formatHistory(history)
        }),
    },
    current: () => disk.current,
    setCurrent: (commit) =>
      step(`current ${commit?.slice(0, 1) ?? "none"}`, () => {
        if (commit !== undefined && !disk.built.has(commit))
          problems.push("current named a version that is not whole")
        disk.current = commit
      }),
    diskFull: () => options.diskFull ?? fullAt("boot"),
    withdrawn: () => options.withdrawn ?? Promise.resolve(undefined),
    fetch: () =>
      Promise.resolve(step("fetch", () => options.fetchFails !== true)),
    updatable: () => Promise.resolve(options.updatable ?? true),
    built: (commit) =>
      Promise.resolve(disk.built.has(commit) && !disk.stale.has(commit)),
    whole: (commit) => disk.built.has(commit) && !disk.spoiled.has(commit),
    startable: (commit) => !disk.spoiled.has(commit),
    add: (commit) => {
      if (commit === disk.current)
        problems.push("the version current names was made again")
      step(
        `add ${commit.slice(0, 1)}`,
        () => {
          disk.built.delete(commit)
          disk.partial.add(commit)
        },
        () => disk.partial.add(commit)
      )
      return Promise.resolve()
    },
    build: (commit) => {
      step(`build ${commit.slice(0, 1)}`, () => {
        const how = versions[commit]?.builds
        if (how === "fails") throw new UpdateFailure("build_failed", "no")
        if (how === "disk_full")
          throw Object.assign(new Error("full"), { code: "ENOSPC" })
        disk.partial.delete(commit)
        disk.stale.delete(commit)
        disk.spoiled.delete(commit)
        disk.built.add(commit)
        if (options.stopped === "meanwhile") {
          memory.stoppedByOwner = true
          memory.stack = undefined
        }
      })
      return Promise.resolve()
    },
    removeVersion: (commit) => {
      if (commit === disk.current)
        problems.push("the version current names was removed")
      step(
        "remove version",
        () => {
          disk.built.delete(commit)
          disk.partial.delete(commit)
          disk.spoiled.delete(commit)
        },
        () => {
          disk.built.delete(commit)
          disk.partial.add(commit)
        }
      )
      return Promise.resolve()
    },
    checkStart: (commit) => {
      const problem = versions[commit]?.checks
      return Promise.resolve({
        ...(problem === undefined ? {} : { problem }),
        databases: Object.fromEntries(
          opened(versions[commit]).map((name) => [name, pathOf(name)])
        ),
      })
    },
    stoppedByOwner: () => Promise.resolve(memory.stoppedByOwner),
    unloadAgent: () => {
      step("unload agent", () => {
        memory.agentLoaded = false
        if (disk.agent !== undefined)
          disk.agent =
            disk.current === undefined ||
            versions[disk.current]?.unaware === true
              ? "checkout"
              : "installed"
      })
      return Promise.resolve()
    },
    stopStack: () => {
      step("stop", () => {
        memory.stack = undefined
        memory.trial = undefined
        memory.half = false
        memory.dead = undefined
      })
      return Promise.resolve()
    },
    portsInUse: () =>
      Promise.resolve(
        memory.stack === undefined && memory.trial === undefined
          ? []
          : ["port 3000"]
      ),
    openElsewhere: () =>
      Promise.resolve(opens-- > 0 ? ["the databases, by pid 7"] : []),
    databases: () =>
      Object.fromEntries(opened(undefined).map((name) => [name, pathOf(name)])),
    databaseState: (path): DatabaseState => {
      const name = nameOf(path)
      const database = disk.databases[name]
      if (database === undefined) return { path, there: false, schema: "0" }
      if (memory.stack !== undefined || memory.trial !== undefined)
        problems.push(`the ${name} database was read while eido ran`)
      return {
        path,
        there: true,
        schema: String(database.schema),
        ...(name === "gate" ? { head: String(database.log.length) } : {}),
        ...(name === "core"
          ? { hidden: String(database.hidden), did: String(database.did) }
          : {}),
      }
    },
    nothingDecided: (path, head) =>
      (disk.databases[nameOf(path)]?.log ?? [])
        .slice(Number(head ?? 0))
        .every((row) => row === "start"),
    saveDatabase: (path, id, name) =>
      step(
        `copy ${name}`,
        () => {
          if (options.copyFails === "disk_full")
            throw Object.assign(new Error("full"), { code: "ENOSPC" })
          const database = disk.databases[nameOf(path)]
          if (memory.stack !== undefined) problems.push("copied while eido ran")
          if (database !== undefined)
            disk.copies.set(`${id}/${name}`, clone(database))
        },
        () => {
          const database = disk.databases[nameOf(path)]
          if (database !== undefined)
            disk.copies.set(`${id}/${name}`, {
              ...clone(database),
              rows: [],
              torn: true,
            })
        }
      ),
    restoreDatabase: (was, id, name) =>
      step(
        `restore ${name}`,
        () => {
          if (memory.stack !== undefined || memory.trial !== undefined)
            problems.push("restored while eido ran")
          if (restoresToFail > 0) {
            restoresToFail--
            throw new Error("the disk did not answer")
          }
          const copy = disk.copies.get(`${id}/${name}`)
          if (was.there && copy === undefined) throw new Error("no copy")
          disk.databases[nameOf(was.path)] =
            was.there && copy !== undefined ? clone(copy) : undefined
        },
        () => {
          const database = disk.databases[nameOf(was.path)]
          if (database !== undefined) database.torn = true
        }
      ),
    trial: (commit) =>
      Promise.resolve(
        step(
          "trial",
          () => run(commit, true),
          () => {
            run(commit, true)
            for (const name of opened(versions[commit])) {
              const database = disk.databases[name]
              if (database !== undefined) database.torn = true
            }
          }
        )
      ),
    startStack: (commit) => {
      step(
        "start",
        () => {
          memory.agentLoaded = agentInstalled && refusals-- <= 0
          if (agentInstalled) disk.agent = "installed"
          if (disk.current !== commit)
            problems.push("started a version that is not current")
          boot()
        },
        () => {
          memory.agentLoaded = agentInstalled
          memory.half = memory.stack === undefined
        }
      )
      return Promise.resolve()
    },
    loadAgent: () => {
      step("load agent", () => {
        memory.agentLoaded ||= agentInstalled && refusals-- <= 0
        if (memory.agentLoaded) boot()
      })
      return Promise.resolve(memory.agentLoaded)
    },
    answers: (commit, verified) => {
      const how = versions[commit]?.live
      return Promise.resolve(
        memory.stack === commit &&
          (how === undefined ||
            how === "records" ||
            (how === "unverified" && !verified))
      )
    },
    died: () => Promise.resolve(memory.dead),
    forgetCopies: (history) =>
      step(
        "forget copies",
        () => {
          const kept = history.kept.map(({ backup }) => backup)
          for (const name of disk.copies.keys())
            if (!kept.includes(name.split("/")[0])) disk.copies.delete(name)
        },
        () => {
          const [first] = disk.copies.keys()
          if (first !== undefined && history.kept.every((k) => !k.backup))
            disk.copies.delete(first)
        }
      ),
    repointAgents: () => {
      step("repoint", () => undefined)
      return Promise.resolve()
    },
    clean: (history) => {
      const kept = history.kept.map(({ commit }) => commit)
      const old = (set: Set<string>) =>
        [...set].filter(
          (commit) => commit !== disk.current && !kept.includes(commit)
        )
      step(
        "clean",
        () => {
          for (const set of [disk.built, disk.partial])
            for (const commit of old(set)) set.delete(commit)
        },
        () => {
          for (const commit of old(disk.built)) {
            disk.built.delete(commit)
            disk.partial.add(commit)
          }
        }
      )
      return Promise.resolve()
    },
  }

  const journal = (change: Partial<Journal> = {}): Journal => ({
    format: 1,
    id: ID,
    kind: "app",
    ...(from === undefined ? {} : { from }),
    commit: NEW,
    ...(layout === "checkout" ? { checkout: "/checkout" } : {}),
    startedAt: now,
    phase: "getting",
    news: [],
    ...change,
  })

  /** Runs the runner once; "killed" when a cut ended it. */
  async function go(fresh: boolean): Promise<Outcome | undefined | "killed"> {
    try {
      const outcome = await createRun(mac)(fresh)
      return dead ? "killed" : outcome
    } catch (error) {
      if (!(error instanceof Killed)) throw error
      return "killed"
    } finally {
      if (dead) memory.locked = false
    }
  }

  /** The update has ended and its journal is still there, as `readUpdateState` sees it. */
  const leftover = (): boolean =>
    disk.journal !== undefined &&
    parseJournal(disk.journal).id === parseHistory(disk.history).ended

  return {
    disk,
    memory,
    mac,
    said,
    names,
    counts,
    problems,
    promised,
    versions,
    aborter,
    journal,
    turn,
    go,
    advance: (ms: number) => {
      now += ms
    },
    cutAt: (next: Cut | undefined) => {
      cut = next
      dead = false
      counts.effects = 0
    },
    write: (next: Journal) => {
      disk.journal = formatJournal(next)
    },
    history: () =>
      disk.history === undefined ? EMPTY_HISTORY : parseHistory(disk.history),
    /** The Mac is on again and the owner has logged in: launchd loads the agent from its plist. */
    powerOn: () => {
      now += 60_000
      bootedAt = now
      memory.stack = undefined
      memory.trial = undefined
      memory.half = false
      memory.dead = undefined
      memory.locked = false
      memory.agentLoaded = disk.agent !== undefined
      if (memory.agentLoaded) boot()
    },
    /**
     * The supervisor's timer (`tick`) or the parent of a runner that died: whoever sees that there
     * is something to finish goes on with it, and nobody does when there is not.
     */
    settle: async (): Promise<void> => {
      for (let tries = 0; ; tries++) {
        if (tries > 20) throw new Error("the update never ended")
        if (turn() === "recover" || leftover()) await go(false)
        // A journal just written has no runner yet; a minute later it has, or needs one.
        else if (disk.journal === undefined) break
        now += 31 * 60_000
      }
      if (memory.agentLoaded) boot()
    },
  }
}
