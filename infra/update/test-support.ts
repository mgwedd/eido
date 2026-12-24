// A Mac in memory for the update's tests. Everything an update does goes through one counter, so a
// test can cut the power, or kill the runner, before, in the middle of or after any single step,
// and then let the Mac start again the way launchd would: from what is on the disk alone.
import { EMPTY_HISTORY, formatHistory, parseHistory } from "./history.ts"
import {
  formatJournal,
  parseJournal,
  turnOf,
  type DatabaseName,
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
  /** Its trial passes, and the live one does this. `records`: the owner approves something at once. */
  live?: "records" | "silent" | "records then silent" | "unverified"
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
    torn: false,
  })
  const disk = {
    journal: undefined as string | undefined,
    history: undefined as string | undefined,
    current: layout === "installed" ? OLD : (undefined as string | undefined),
    built: new Set<string>(layout === "installed" ? [OLD] : []),
    partial: new Set<string>(),
    databases: (options.databases === false
      ? { gate: undefined, core: undefined }
      : {
          gate: fresh(["approved before"]),
          core: fresh(["mail"]),
        }) as Record<DatabaseName, Database | undefined>,
    copies: new Map<string, Database>(),
    agent: agentInstalled ? layout : undefined,
  }
  /** What runs in memory; a power cut empties it. */
  const memory = {
    /** The version whose gate, core and web run. */
    stack: from as string | undefined,
    trial: undefined as string | undefined,
    agentLoaded: agentInstalled,
    locked: false,
    /** Only the gate came up: a start leaves such a stack as it is. */
    half: false,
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
  let restoresToFail = options.restoreFails ?? 0
  const aborter = new AbortController()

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
    const result = act()
    if (here === "after") throw new Killed(name)
    return result
  }

  const live = (name: DatabaseName): Database | undefined =>
    disk.databases[name]
  const clone = (database: Database): Database => ({
    ...database,
    rows: [...database.rows],
    log: [...database.log],
  })

  /** Starts gate, core and web of a version on the databases as they are. */
  function run(commit: string, trial: boolean): Why | undefined {
    const version = versions[commit]
    if (version === undefined) throw new Error(`no version ${commit}`)
    for (const name of ["gate", "core"] as const) {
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
        torn: version.migrates !== undefined,
      }
      if (version.migrates === "fails") return "database_failed"
      if (version.migrates === "hangs") return "did_not_answer"
    }
    if (trial) memory.trial = commit
    else memory.stack = commit
    if (!trial) disk.databases.gate?.log.push("start")
    if (!trial && version.live?.startsWith("records") === true) {
      const row = `approved in ${commit.slice(0, 1)}`
      disk.databases.gate?.rows.push(row)
      disk.databases.gate?.log.push(row)
      promised.push(row)
    }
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
    if (memory.stack !== undefined || memory.half) return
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
    diskFull: () => options.diskFull ?? false,
    withdrawn: () => options.withdrawn ?? Promise.resolve(undefined),
    fetch: () =>
      Promise.resolve(step("fetch", () => options.fetchFails !== true)),
    updatable: () => Promise.resolve(options.updatable ?? true),
    built: (commit) => Promise.resolve(disk.built.has(commit)),
    add: (commit) => {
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
        disk.built.add(commit)
      })
      return Promise.resolve()
    },
    removeVersion: (commit) => {
      step(
        "remove version",
        () => {
          disk.built.delete(commit)
          disk.partial.delete(commit)
        },
        () => {
          disk.built.delete(commit)
          disk.partial.add(commit)
        }
      )
      return Promise.resolve()
    },
    checkStart: (commit) => Promise.resolve(versions[commit]?.checks),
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
      })
      return Promise.resolve()
    },
    portsInUse: () =>
      Promise.resolve(
        memory.stack === undefined && memory.trial === undefined
          ? []
          : ["port 3000"]
      ),
    databaseState: (name): DatabaseState => {
      const database = live(name)
      if (database === undefined) return { there: false, schema: "0" }
      if (memory.stack !== undefined || memory.trial !== undefined)
        problems.push(`the ${name} database was read while eido ran`)
      return {
        there: true,
        schema: String(database.schema),
        ...(name === "gate" ? { head: String(database.log.length) } : {}),
      }
    },
    startedOnly: (head) =>
      (live("gate")?.log ?? [])
        .slice(Number(head ?? 0))
        .every((row) => row === "start"),
    saveDatabase: (name, id) =>
      step(
        `copy ${name}`,
        () => {
          if (options.copyFails === "disk_full")
            throw Object.assign(new Error("full"), { code: "ENOSPC" })
          const database = live(name)
          if (memory.stack !== undefined) problems.push("copied while eido ran")
          if (database !== undefined)
            disk.copies.set(`${id}/${name}`, clone(database))
        },
        () => {
          const database = live(name)
          if (database !== undefined)
            disk.copies.set(`${id}/${name}`, {
              ...clone(database),
              rows: [],
              torn: true,
            })
        }
      ),
    restoreDatabase: (name, id, was) =>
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
          disk.databases[name] =
            was.there && copy !== undefined ? clone(copy) : undefined
        },
        () => {
          const database = live(name)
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
            for (const name of ["gate", "core"] as const) {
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
          memory.agentLoaded = agentInstalled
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
        memory.agentLoaded = agentInstalled
        boot()
      })
      return Promise.resolve()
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
    repointAgents: () => {
      step("repoint", () => undefined)
      return Promise.resolve()
    },
    clean: (history) => {
      step("clean", () => {
        const kept = history.kept.map(({ commit }) => commit)
        for (const set of [disk.built, disk.partial])
          for (const commit of set)
            if (commit !== disk.current && !kept.includes(commit))
              set.delete(commit)
      })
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
      memory.locked = false
      memory.agentLoaded = disk.agent !== undefined
      if (memory.agentLoaded) boot()
    },
    /** The supervisor's timer, or the parent of a runner that died: whoever sees it goes on. */
    settle: async (): Promise<void> => {
      for (
        let tries = 0;
        turn() !== "go" || disk.journal !== undefined;
        tries++
      ) {
        if (tries > 20) throw new Error("the update never ended")
        if (turn() === "recover" || tries > 0) await go(false)
        now += 31 * 60_000
      }
      if (memory.agentLoaded) boot()
    },
  }
}
