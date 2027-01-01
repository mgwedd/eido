// One fault at every file operation of an update: the real files.ts, databases.ts, journal.ts and
// history.ts on real directories and real databases. After each operation the process can be gone,
// and at each one the disk can be full, once or from then on. Then the Mac goes on by
// itself, and what is left has to be one whole version with its own databases. Only processes are
// stood in for: a version that is "started" opens and migrates its databases and is then killed,
// so its log of changes stays beside them. run.test.ts has the same for the steps in between.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { afterAll, describe, expect, it } from "vitest"

import {
  databaseState,
  nothingDecided,
  restoreDatabase,
  saveDatabase,
  takeLock,
} from "./databases.ts"
import { cleanVersions, forgetCopies } from "./effects.ts"
import {
  installedVersion,
  makeApp,
  pointCurrent,
  readText,
  writeWhole,
} from "./files.ts"
import { formatHistory, parseHistory } from "./history.ts"
import { formatJournal, parseJournal, turnOf } from "./journal.ts"
import { appLayout, versionDir } from "./layout.ts"
import { createRun, type Mac } from "./run.ts"
import { ID, NEW, OLD } from "./test-support.ts"

const FAULTS = ["dies", "full once", "full on"] as const
type Fault = (typeof FAULTS)[number]

/** Which file operation goes wrong, and how; `count` goes on over the whole run. */
const fault = {
  on: false,
  count: 0,
  at: -1,
  how: "dies" as Fault,
  dead: false,
}
class Killed extends Error {}

/** The operations that write, by whether they need room on the disk. */
const WRITES = {
  copyFileSync: true,
  mkdirSync: true,
  symlinkSync: true,
  linkSync: true,
  writeFileSync: true,
  openSync: false,
  chmodSync: false,
  fsyncSync: false,
  renameSync: false,
  rmSync: false,
} as const
const real = new Map<string, unknown>()
for (const [name, needsRoom] of Object.entries(WRITES)) {
  const act: unknown = Reflect.get(fs, name)
  if (typeof act !== "function") throw new Error(`node has no ${name}`)
  real.set(name, act)
  Reflect.set(fs, name, (...args: unknown[]): unknown => {
    const run = (): unknown => Reflect.apply(act, fs, args)
    if (!fault.on) return run()
    if (fault.dead) throw new Killed(name)
    const index = fault.count++
    const here = index === fault.at
    if (fault.how === "full once" || fault.how === "full on") {
      const full =
        fault.at >= 0 &&
        (here || (fault.how === "full on" && index > fault.at && needsRoom))
      if (full) throw Object.assign(new Error("full"), { code: "ENOSPC" })
      return run()
    }
    const result = run()
    fault.dead = here
    if (here) throw new Killed(name)
    return result
  })
}
syncBuiltinESMExports()
afterAll(() => {
  for (const [name, act] of real) Reflect.set(fs, name, act)
  syncBuiltinESMExports()
})
/** What the test does itself, or a version that runs: no part of the update. */
function apart<T>(work: () => T): T {
  const { on } = fault
  fault.on = false
  try {
    return work()
  } finally {
    fault.on = on
  }
}

type Scene = {
  /** How the new version does; good unless it says otherwise. */
  trial?: "fails"
  live?: "silent" | "decides" | "dies"
  /** It brings no new schema, and no database of its own. */
  same?: true
  /** The version that runs has no directory of its own yet. */
  first?: true
  results: readonly string[]
}

const uid = process.getuid?.() ?? -1

function createMac(scene: Scene) {
  const root = fs.mkdtempSync(join(tmpdir(), "eido-faults-"))
  const layout = appLayout(join(root, "stack"), join(root, "logs"))
  const known = {
    gate: join(root, "gate", "eido-control.db"),
    core: join(root, "core", "eido-data.db"),
  }
  const third = join(root, "third", "eido-third.db")
  const news = scene.same === true ? known : { ...known, third }
  const schemaOf = (commit: string) =>
    commit === OLD || scene.same === true ? 1 : 2
  const problems: string[] = []
  /** What the owner approved in the new version; none of it may ever be lost. */
  const promised: string[] = []
  const mark = (commit: string) => join(versionDir(layout, commit), "whole")
  const whole = (commit: string) => apart(() => fs.existsSync(mark(commit)))
  const memory = {
    running: undefined as string | undefined,
    dead: undefined as string | undefined,
    now: 1_000_000,
  }

  function start(commit: string, trial: boolean): void {
    const paths = commit === NEW ? news : known
    for (const [name, path] of Object.entries(paths)) {
      fs.mkdirSync(dirname(path), { recursive: true })
      const db = new DatabaseSync(path)
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0")
      const schema = Number(
        db.prepare("PRAGMA user_version").get()?.["user_version"]
      )
      if (schema > schemaOf(commit))
        problems.push(`${commit.slice(0, 1)} ran on a newer ${name} database`)
      if (schema === 0)
        db.exec(`CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('before');
          CREATE TABLE audit_log (seq INTEGER PRIMARY KEY, actor TEXT, action TEXT, detail_hash TEXT, prev_hash TEXT);
          INSERT INTO audit_log VALUES (1, 'approver', 'first', 'x', 'y'); PRAGMA user_version = 1`)
      if (schema < schemaOf(commit) && schemaOf(commit) === 2) {
        db.exec("ALTER TABLE notes ADD COLUMN more; PRAGMA user_version = 2")
        if (trial && scene.trial === "fails") db.exec("DELETE FROM notes")
      }
      const log = (actor: string, action: string) =>
        db.exec(
          `INSERT INTO audit_log (actor, action, detail_hash, prev_hash) VALUES ('${actor}', '${action}', 'x', 'y')`
        )
      if (!trial) log("system", "policy.loaded")
      if (
        !trial &&
        commit === NEW &&
        scene.live === "decides" &&
        name === "gate"
      ) {
        const text = `approved ${String(promised.length)}`
        promised.push(text)
        db.exec(`INSERT INTO notes (text) VALUES ('${text}')`)
        log("executor", "execute.started")
      }
      // Killed, not closed: its log of changes stays where it is.
      const files = ["", "-wal", "-shm"].filter((end) =>
        fs.existsSync(path + end)
      )
      for (const end of files) fs.copyFileSync(path + end, `${path}.kept${end}`)
      db.close()
      for (const end of files) fs.renameSync(`${path}.kept${end}`, path + end)
    }
  }

  const alive = () => {
    if (fault.dead) throw new Killed("dead")
  }
  /** Something the update has done for it, which a dead process no longer does. */
  const does = <T>(work: () => T): Promise<T> =>
    new Promise((resolve) => {
      alive()
      resolve(apart(work))
    })
  const mac: Mac = {
    now: () => memory.now,
    sleep: (ms) =>
      does(() => {
        memory.now += ms
      }),
    bootedAt: () => 0,
    signal: new AbortController().signal,
    out: () => undefined,
    lock: () => takeLock(layout.lock, 100),
    keepAwake: () => undefined,
    journal: {
      read: () => readText(layout.journal),
      write: (journal) => writeWhole(layout.journal, formatJournal(journal)),
      remove: () => fs.rmSync(layout.journal, { force: true }),
    },
    history: {
      read: () => readText(layout.history),
      write: (history) => writeWhole(layout.history, formatHistory(history)),
    },
    current: () => installedVersion(layout, uid),
    setCurrent: (commit) => {
      pointCurrent(layout, commit)
      if (commit !== undefined && !whole(commit))
        problems.push("current named a version that is not whole")
    },
    diskFull: () => false,
    withdrawn: () => Promise.resolve(undefined),
    fetch: () => does(() => true),
    updatable: () => Promise.resolve(true),
    built: (commit) => Promise.resolve(whole(commit)),
    whole,
    startable: whole,
    add: async (commit) => {
      await does(() => undefined)
      if (commit === mac.current()) problems.push("made current again")
      fs.rmSync(versionDir(layout, commit), { recursive: true, force: true })
      fs.mkdirSync(versionDir(layout, commit), { mode: 0o700 })
    },
    build: async (commit) => {
      await does(() => undefined)
      fs.writeFileSync(mark(commit), "")
    },
    removeVersion: async (commit) => {
      await does(() => undefined)
      if (commit === mac.current()) problems.push("removed current")
      fs.rmSync(versionDir(layout, commit), { recursive: true, force: true })
    },
    checkStart: () => does(() => ({ databases: news })),
    stoppedByOwner: () => Promise.resolve(false),
    unloadAgent: () => does(() => undefined),
    stopStack: () =>
      does(() => {
        memory.running = undefined
        memory.dead = undefined
      }),
    portsInUse: () => Promise.resolve([]),
    openElsewhere: () => Promise.resolve([]),
    databases: () => known,
    databaseState: (path) => {
      alive()
      return databaseState(path)
    },
    nothingDecided,
    saveDatabase: (path, id, name) => {
      alive()
      saveDatabase(path, join(layout.backup, id, `${name}.db`))
    },
    restoreDatabase: (was, id, name) => {
      alive()
      if (memory.running !== undefined) problems.push("restored while it ran")
      restoreDatabase(was.path, join(layout.backup, id, `${name}.db`), was)
    },
    trial: (commit) =>
      does(() => {
        start(commit, true)
        return scene.trial === "fails" ? "database_failed" : undefined
      }),
    startStack: (commit) =>
      does(() => {
        if (mac.current() !== commit) problems.push("started not current")
        start(commit, false)
        if (commit === NEW && scene.live === "dies") memory.dead = "gate"
        else memory.running = commit
      }),
    loadAgent: () => does(() => true),
    answers: (commit) =>
      does(
        () =>
          memory.running === commit &&
          (commit === OLD || scene.live === undefined)
      ),
    died: () => does(() => memory.dead),
    forgetCopies: (history) => {
      alive()
      forgetCopies(layout, history, memory.now)
    },
    repointAgents: () => does(() => undefined),
    clean: async (history) => {
      alive()
      await cleanVersions(layout, uid, history, memory.now, () =>
        Promise.resolve()
      )
    },
  }

  /** One run of the runner, with `at` as the operation that goes wrong. */
  async function go(fresh: boolean, at = -1, how: Fault = "dies") {
    Object.assign(fault, { on: true, count: 0, at, how, dead: false })
    try {
      await createRun(mac)(fresh)
    } catch (error) {
      // Its parent starts it again.
      if (at < 0) throw error
    } finally {
      fault.on = false
    }
    return fault.count
  }

  /** What is wrong once the Mac has gone on by itself; nothing, whatever happened. */
  async function settle(): Promise<{ result?: string; wrong: string[] }> {
    for (let tries = 0; tries < 8 && fs.existsSync(layout.journal); tries++) {
      memory.now += 31 * 60_000
      await go(false)
    }
    const wrong = [...problems]
    const text = readText(layout.journal)
    const { last, ended } = parseHistory(readText(layout.history))
    const current = mac.current()
    const turn = turnOf({
      journal: text === undefined ? undefined : parseJournal(text),
      ended,
      current,
      running: false,
      now: memory.now,
    })
    if (text !== undefined || turn !== "go") wrong.push("it never ended")
    // Before the first update nothing is `current`, and the checkout runs.
    const stands = current ?? OLD
    if (current === undefined ? scene.first !== true : !whole(current))
      wrong.push("current is no whole version")
    if (memory.running !== stands)
      wrong.push(`runs ${memory.running ?? "nothing"}, current is ${stands}`)
    if (fs.existsSync(third) !== (stands === NEW && scene.same !== true))
      wrong.push("the third database does not belong to it")
    for (const [name, path] of Object.entries(known)) {
      const db = new DatabaseSync(path, { readOnly: true })
      const read = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => Object.values(row)[0])
      if (read("PRAGMA user_version")[0] !== schemaOf(stands))
        wrong.push(`the ${name} database is another version's`)
      if (read("PRAGMA integrity_check")[0] !== "ok")
        wrong.push(`the ${name} database is torn`)
      const rows = ["before", ...(name === "gate" ? promised : [])]
      if (read("SELECT text FROM notes").join() !== rows.join())
        wrong.push(`the ${name} database lost something`)
      db.close()
    }
    if (last?.result !== "stuck" && fs.readdirSync(layout.backup).length > 0)
      wrong.push("copies of the databases are left")
    fs.rmSync(root, { recursive: true, force: true })
    return {
      ...(last === undefined ? {} : { result: last.result }),
      wrong,
    }
  }

  makeApp(layout)
  if (scene.first !== true) {
    fs.mkdirSync(versionDir(layout, OLD), { mode: 0o700 })
    fs.writeFileSync(mark(OLD), "")
    pointCurrent(layout, OLD)
  }
  start(OLD, false)
  memory.running = OLD
  writeWhole(
    layout.journal,
    formatJournal({
      format: 1,
      id: ID,
      kind: "app",
      from: OLD,
      commit: NEW,
      startedAt: memory.now,
      phase: "getting",
      news: [],
    })
  )
  return { go, settle }
}

const BACK = ["went_back", "nothing_changed"]
const SCENES: Record<string, Scene> = {
  "a good version": { results: ["installed", ...BACK] },
  "a first update with a bad migration": {
    first: true,
    trial: "fails",
    results: BACK,
  },
  "a version that is silent once live": { live: "silent", results: BACK },
  "one that dies, with no new schema": {
    live: "dies",
    same: true,
    results: BACK,
  },
  // What was approved is kept, by staying on the version that can read it.
  "one that is silent after an approval": {
    live: "decides",
    results: ["stuck", ...BACK],
  },
}

describe.skipIf(process.platform === "win32")(
  "one fault at any file operation",
  () => {
    it.each(Object.entries(SCENES))(
      "%s ends whole",
      async (_, scene) => {
        const total = await createMac(scene).go(true)
        expect(total).toBeGreaterThan(30)
        const bad: string[] = []
        for (let at = 0; at < total; at++)
          for (const how of FAULTS) {
            const mac = createMac(scene)
            await mac.go(true, at, how)
            const { result = "none", wrong } = await mac.settle()
            if (!scene.results.includes(result)) wrong.push(`ended ${result}`)
            if (wrong.length > 0)
              bad.push(`${how} at ${String(at)}: ${wrong.join("; ")}`)
          }
        expect(bad).toEqual([])
      },
      120_000
    )
  }
)
