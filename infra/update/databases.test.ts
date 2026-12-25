import { spawn } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  databasePaths,
  databaseState,
  DATABASES,
  nothingDecided,
  lockHeld,
  restoreDatabase,
  saveDatabase,
  takeLock,
  type Database,
} from "./databases.ts"

let dir: string
let path: string
let copy: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-databases-"))
  path = join(dir, "live.db")
  copy = join(dir, "backup", "live.db")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const change = (sql: string) => {
  const db = new DatabaseSync(path)
  db.exec(sql)
  db.close()
}
const rows = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db
      .prepare("SELECT text FROM notes ORDER BY rowid")
      .all()
      .map((row) => row["text"])
  } finally {
    db.close()
  }
}
const GATE = `PRAGMA journal_mode = WAL;
  CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one');
  CREATE TABLE audit_log (seq INTEGER PRIMARY KEY, detail_hash TEXT, prev_hash TEXT);
  INSERT INTO audit_log VALUES (1, 'a', 'b');
  PRAGMA user_version = 4;`

describe.skipIf(process.platform === "win32")("a database in an update", () => {
  it("is known by its schema versions and its newest audit row", () => {
    expect(databaseState(path)).toEqual({
      path,
      there: false,
      schema: "0",
    })
    change(GATE)
    const before = databaseState(path)
    expect(before).toEqual({ path, there: true, schema: "4", head: "1:a:b" })
    change("INSERT INTO notes VALUES ('two')")
    expect(databaseState(path)).toEqual(before)
    change("INSERT INTO audit_log VALUES (2, 'c', 'd')")
    expect(databaseState(path).head).toBe("2:c:d")
    change("CREATE TABLE ledger_schema (version INTEGER)")
    change("INSERT INTO ledger_schema VALUES (12)")
    expect(databaseState(path).schema).toBe("4.12")
    change("DELETE FROM audit_log")
    expect(databaseState(path)).toEqual({ path, there: true, schema: "4.12" })
  })

  it("knows a start from anything the owner or eido decided since", () => {
    const log = (seq: number, action: string, actor = "system") =>
      change(
        `INSERT INTO audit_log (seq, actor, action, detail_hash, prev_hash) VALUES (${String(seq)}, '${actor}', '${action}', 'c', 'd')`
      )
    expect(nothingDecided(path, undefined)).toBe(true)
    expect(nothingDecided(path, "1:a:b")).toBe(false)
    change(GATE)
    change("ALTER TABLE audit_log ADD COLUMN action TEXT")
    change("ALTER TABLE audit_log ADD COLUMN actor TEXT")
    expect(nothingDecided(path, "1:a:b")).toBe(true)
    log(2, "policy.loaded")
    log(3, "control.keychain_locked")
    expect(nothingDecided(path, "1:a:b")).toBe(true)
    // The log it was compared with is not this one.
    expect(nothingDecided(path, "1:a:x")).toBe(false)
    expect(nothingDecided(path, "9:a:b")).toBe(false)
    // The first row has no name that a start writes.
    expect(nothingDecided(path, undefined)).toBe(false)
    log(4, "update.approved", "approver")
    log(5, "policy.loaded")
    expect(nothingDecided(path, "1:a:b")).toBe(false)
    expect(nothingDecided(path, "4:c:d")).toBe(true)
    // What a gate reads by itself, by its exact name.
    log(6, "egress_allowed")
    log(7, "things.read.lists")
    log(8, "mail.read.state")
    expect(nothingDecided(path, "4:c:d")).toBe(true)
    // A read that failed can turn a connector off, and a new name can be anything.
    log(9, "egress_allowed.failed.401")
    expect(nothingDecided(path, "4:c:d")).toBe(false)
    expect(nothingDecided(path, "9:c:d")).toBe(true)
    log(10, "mail.read.state.changed")
    expect(nothingDecided(path, "9:c:d")).toBe(false)
    // An alert eido sent by itself follows changes that were made.
    log(11, "changes.many", "gate")
    expect(nothingDecided(path, "10:c:d")).toBe(false)
    // A waiting proposal that eido let go changed nothing; anybody else's step on one counts.
    log(12, "intent.transition")
    expect(nothingDecided(path, "11:c:d")).toBe(true)
    for (const [index, actor] of ["approver", "executor", "policy"].entries()) {
      log(13 + index, "intent.transition", actor)
      expect(nothingDecided(path, `${String(12 + index)}:c:d`)).toBe(false)
    }
  })

  it("comes back as it was, whatever the new version did and left behind", () => {
    change(GATE)
    chmodSync(path, 0o640)
    const was = databaseState(path)
    saveDatabase(path, copy)
    expect(statSync(copy).mode & 0o777).toBe(0o600)
    change("DELETE FROM notes; PRAGMA user_version = 5")
    // A process that was killed leaves its log of changes beside the file.
    const open = new DatabaseSync(path)
    open.exec("INSERT INTO notes VALUES ('half')")
    const left = join(dir, "left-wal")
    copyFileSync(`${path}-wal`, left)
    open.close()
    copyFileSync(left, `${path}-wal`)
    writeFileSync(`${path}-shm`, "old")

    restoreDatabase(path, copy, was)
    expect(databaseState(path)).toEqual(was)
    expect(rows(path)).toEqual(["one"])
    expect(statSync(path).mode & 0o777).toBe(0o640)
    // Again, as after a power cut in the middle of it.
    writeFileSync(path, "torn")
    writeFileSync(join(dir, ".eido-restore.tmp"), "torn")
    restoreDatabase(path, copy, was)
    expect(rows(path)).toEqual(["one"])
    expect(readdirSync(dir).filter((name) => name.includes("tmp"))).toEqual([])
    rmSync(path)
    restoreDatabase(path, copy, was)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("leaves nothing half done behind when it cannot be put back", () => {
    change(GATE)
    const before = databaseState(path)
    expect(() => restoreDatabase(path, join(dir, "gone.db"), before)).toThrow()
    expect(readdirSync(dir)).toEqual(["live.db"])
    expect(rows(path)).toEqual(["one"])
  })

  it("can be one more, which one line says, and need not be there", () => {
    const third: Database = {
      name: "third",
      of: "gate",
      dir: "EIDO_GATE_DATA_DIR",
      file: "eido-third.db",
      migrations: [],
    }
    const config = {
      processes: [
        { name: "gate", env: { EIDO_GATE_DATA_DIR: join(dir, "gate") } },
        { name: "core", env: { EIDO_DATA_DIR: join(dir, "core") } },
      ] as const,
    }
    expect(databasePaths(config)).toEqual({
      gate: join(dir, "gate", "eido-control.db"),
      core: join(dir, "core", "eido-data.db"),
    })
    const { third: at = "" } = databasePaths(config, [...DATABASES, third])
    expect(at).toBe(join(dir, "gate", "eido-third.db"))
    expect(databaseState(at)).toMatchObject({ there: false })
    // Its version is its own, whatever the others are at.
    mkdirSync(join(dir, "gate"))
    const db = new DatabaseSync(at)
    db.exec("PRAGMA user_version = 41")
    db.close()
    expect(databaseState(at)).toEqual({ path: at, there: true, schema: "41" })
    expect(() =>
      databasePaths(config, [{ ...third, dir: "EIDO_NOWHERE" }])
    ).toThrow("no third data directory")
  })

  it("is removed when there was none before", () => {
    const was = databaseState(path)
    saveDatabase(path, copy)
    expect(existsSync(copy)).toBe(false)
    change(GATE)
    restoreDatabase(path, copy, was)
    expect(databaseState(path)).toEqual(was)
    restoreDatabase(join(dir, "never", "x.db"), copy, was)
  })

  it("keeps no copy that is not whole", () => {
    writeFileSync(path, "this is no database, however long it goes on")
    expect(() => saveDatabase(path, copy)).toThrow()
    expect(existsSync(copy)).toBe(false)
  })
})

describe.skipIf(process.platform === "win32")("the runner's lock", () => {
  it("is held by one, seen by all, and gone when that one ends", () => {
    const lock = join(dir, "lock")
    expect(lockHeld(lock)).toBe(false)
    const release = takeLock(lock)
    expect(release).toBeDefined()
    expect(lockHeld(lock)).toBe(true)
    expect(takeLock(lock, 0)).toBeUndefined()
    release?.()
    expect(lockHeld(lock)).toBe(false)
    takeLock(lock, 0)?.()
  })

  it("does not outlive a runner that was killed", async () => {
    const lock = join(dir, "lock")
    const holder = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "-e",
        `import { DatabaseSync } from "node:sqlite"
         const db = new DatabaseSync(process.argv[1])
         db.exec("BEGIN EXCLUSIVE")
         console.log("held")
         setInterval(() => db, 1000)`,
        lock,
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    await new Promise((resolve) => holder.stdout.once("data", resolve))
    expect(lockHeld(lock)).toBe(true)
    expect(takeLock(lock, 0)).toBeUndefined()
    const gone = new Promise((resolve) => holder.once("exit", resolve))
    holder.kill("SIGKILL")
    await gone
    expect(lockHeld(lock)).toBe(false)
    const release = takeLock(lock, 0)
    expect(release).toBeDefined()
    release?.()
  })
})
