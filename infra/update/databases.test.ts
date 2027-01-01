import { spawn, spawnSync } from "node:child_process"
import type * as Fs from "node:fs"
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  databasePaths,
  databaseState,
  DATABASES,
  nothingDecided,
  lockHeld,
  restoreDatabase,
  roomForDatabases,
  saveDatabase,
  takeLock,
  type Database,
} from "./databases.ts"

vi.mock("node:fs", async (original) => {
  const real = await original<typeof Fs>()
  return { ...real, copyFileSync: vi.fn(real.copyFileSync) }
})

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

  it("counts a clearing of the inbox that the new version went on with", () => {
    change(GATE)
    change("ALTER TABLE audit_log ADD COLUMN action TEXT")
    change("ALTER TABLE audit_log ADD COLUMN actor TEXT")
    change(
      "INSERT INTO audit_log VALUES (2, 'c', 'd', 'mail.sort.resumed', 'executor')"
    )
    expect(nothingDecided(path, "1:a:b")).toBe(false)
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
    // One that failed too: the version before finds the same service as it is.
    log(9, "egress_allowed.failed.401")
    expect(nothingDecided(path, "4:c:d")).toBe(true)
    // A new name can be anything.
    log(10, "mail.read.state.changed")
    expect(nothingDecided(path, "9:c:d")).toBe(false)
    // An alert eido sent by itself follows changes that were made.
    log(11, "changes.many", "gate")
    expect(nothingDecided(path, "10:c:d")).toBe(false)
    // A proposal that waits, or that eido let go, changed nothing; anybody else's step on one counts.
    log(12, "intent.transition")
    log(13, "intent.transition", "policy")
    // An email that was let go and never begun, which every start fails.
    log(14, "intent.transition", "executor")
    expect(nothingDecided(path, "11:c:d")).toBe(true)
    log(15, "intent.transition", "approver")
    expect(nothingDecided(path, "14:c:d")).toBe(false)
  })

  it.each<[string, string, boolean]>([
    ["mail.read.folders.failed.connector_unavailable", "gate", true],
    ["files.read.refused", "gate", true],
    ["things.read.items.not_found", "gate", true],
    ["mail.read.folders.kept", "gate", false],
    // A newer version often brings a newer list of what a connector may do.
    ["connector.disabled_outdated", "gate", true],
    ["connector.disabled_auth_failed", "system", true],
    ["grant_revoked", "system", true],
    // This one moves the control checkpoint, which an older database does not match.
    ["connector.disabled_unanchored", "system", false],
    ["connector.enable", "approver", false],
    ["push.sent.201", "gate", true],
    ["push.apns_connector_failed.error", "gate", true],
    // The gate was away while the update ran.
    ["outage.stopped", "gate", true],
    ["outage.relay_unreachable", "gate", true],
    ["control.restored", "gate", false],
    ["push.registered", "approver", false],
    // A routine's notification that reached a device: going back would run it and send it again.
    ["push.routine_result_sent.201", "system", false],
    ["push.apns_routine_not_run_sent.200", "system", false],
    // One that reached nobody.
    ["push.routine_result_failed.500", "system", true],
    ["push.removed", "approver", false],
    ["intent.proposed", "data-plane", true],
    ["intent.tier_escalated", "policy", true],
    // The owner's own edit, and a wish from outside this Mac.
    ["intent.proposed", "approver", false],
    ["intent.remote_proposed", "data-plane", false],
    ["execute.started", "executor", false],
    ["audit.ledger.obligation.done", "data-plane", false],
    ["session.logged_out", "approver", false],
    // With the copy of the cleaner's file, a text the owner deleted would come back.
    ["clean.saved", "approver", false],
    ["clean.deleted", "approver", false],
    // With the copy of the list of hidden people, an earlier stand-in would say who it was again,
    // and one that a reader has been given could come to stand for somebody else.
    ["stand_ins.reset", "approver", false],
    ["assistant.tool_call.ok", "gate", false],
  ])("takes %s by %s for its own doing: %s", (action, actor, own) => {
    change(GATE)
    change("ALTER TABLE audit_log ADD COLUMN action TEXT")
    change("ALTER TABLE audit_log ADD COLUMN actor TEXT")
    change(
      `INSERT INTO audit_log (seq, actor, action, detail_hash, prev_hash) VALUES (2, '${actor}', '${action}', 'c', 'd')`
    )
    expect(nothingDecided(path, "1:a:b")).toBe(own)
  })

  it("tells when the owner took something out of sight in core, with core's own tables", () => {
    const source = (file: string) =>
      readFileSync(
        join(import.meta.dirname, "..", "..", "packages", "core", "src", file),
        "utf8"
      )
    const found = (text: string, pattern: RegExp) =>
      pattern.exec(text)?.[0] ?? `core has no ${String(pattern)}`
    const table = (name: string) =>
      found(
        source("index/schema.ts"),
        new RegExp(`CREATE TABLE ${name} \\([^;]*;`)
      )
    const upload = found(
      source("uploads/uploads.ts"),
      /(?<=UPLOAD_SOURCE = ")[a-z]+/
    )
    change(GATE)
    expect(databaseState(path)).not.toHaveProperty("hidden")
    change("PRAGMA foreign_keys = OFF;" + table("document_heads"))
    change(table("collections") + table("collection_members"))
    const seen = [databaseState(path).hidden]
    const then = (sql: string) => {
      change(`PRAGMA foreign_keys = OFF; ${sql}`)
      seen.push(databaseState(path).hidden)
    }
    const hash = "a".repeat(64)
    // Things the owner adds, and a file that a sync no longer finds: all of it is as before.
    then(`INSERT INTO collections VALUES ('c', 'Papers', 't1', NULL);
      INSERT INTO collection_members VALUES ('c', '${hash}', 't1', NULL);
      INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES
        ('${upload}', 'u', '${hash}', 't1'), ('drive', 'd', NULL, 't1')`)
    expect(new Set(seen)).toEqual(new Set([seen[0]]))
    expect(seen[0]).toBeDefined()
    then("UPDATE collection_members SET removed_at = 't2'")
    then("UPDATE collections SET archived_at = 't2'")
    then("UPDATE document_heads SET sha256 = NULL WHERE source_ref = 'u'")
    then("UPDATE document_heads SET updated_at = 't3' WHERE source_ref = 'u'")
    expect(new Set(seen).size).toBe(5)
    // A version that keeps it in another way.
    then("ALTER TABLE collections RENAME COLUMN archived_at TO closed_at")
    expect(databaseState(path)).toMatchObject({ there: true, schema: "4" })
  })

  it("tells when a memory was changed or deleted, with core's own table", () => {
    const schema = readFileSync(
      join(import.meta.dirname, "../../packages/core/src/memory/schema.ts"),
      "utf8"
    )
    change(GATE)
    change(
      /CREATE TABLE memories \([^;]*?\n\);/.exec(schema)?.[0] ??
        "core has no memories"
    )
    const id = (n: number) =>
      `${String(n).repeat(8)}-0000-4000-8000-000000000000`
    change(`INSERT INTO memories VALUES ('${id(1)}', 'Tea, not coffee', 'chat', 't1', NULL);
      INSERT INTO memories VALUES ('${id(2)}', 'Call me Sam', 'list', 't1', NULL)`)
    const seen = [databaseState(path).hidden]
    change(
      "UPDATE memories SET text = 'Coffee', changed_at = 't2' WHERE text LIKE 'Tea%'"
    )
    seen.push(databaseState(path).hidden)
    change(`DELETE FROM memories WHERE id = '${id(2)}'`)
    seen.push(databaseState(path).hidden)
    expect(new Set(seen).size).toBe(3)
    expect(seen.join()).not.toMatch(/Coffee|Sam/)
  })

  it("tells when the owner did something that only core wrote down, with core's own tables", () => {
    const core = (file: string) =>
      readFileSync(
        join(import.meta.dirname, "..", "..", "packages", "core", "src", file),
        "utf8"
      )
    const table = (file: string, name: string) =>
      new RegExp(
        `CREATE TABLE (?:IF NOT EXISTS )?${name} \\([^;]*?\\n\\);`
      ).exec(core(file))?.[0] ?? `core has no ${name}`
    change(GATE)
    expect(databaseState(path)).not.toHaveProperty("did")
    change(
      [
        "PRAGMA foreign_keys = OFF;",
        table("conversation/schema.ts", "conversation_turns"),
        table("conversation/schema.ts", "ask_leanings_reset"),
        ...[
          "uploads",
          "collections",
          "collection_members",
          "mail_sender_marks",
          "message_clears",
          "catch_up_groups",
          "catch_up_senders",
          "password_finds",
          "password_notice",
          "document_types",
          "accounts",
        ].map((name) => table("index/schema.ts", name)),
        table("ledger/migration.ts", "extractions"),
        ...["profile_history", "entities", "default_entity"].map((name) =>
          table("profile/migration.ts", name)
        ),
        // A sync gives a new account the only one there is, and leaves one from before it alone.
        "INSERT INTO entities VALUES ('home', 'personal', 'Home', 'home', 't1');",
        "INSERT INTO accounts VALUES ('a', 'simplefin', 'Savings', 'USD', NULL, NULL, NULL);",
      ].join("\n")
    )
    const seen = [databaseState(path).did]
    const then = (sql: string) => {
      change(`PRAGMA foreign_keys = OFF; ${sql}`)
      seen.push(databaseState(path).did)
    }
    // What a sync, the model or an answer brings is there again without anybody.
    then(`INSERT INTO conversation_turns VALUES ('1', 'c', 1, 'assistant', 'Hello', 't1', '[]');
      INSERT INTO extractions VALUES (1, 'd', 'bill', 'extracted', '{"a":{"value":1},"b":{"value":2}}', 'm', 't1', NULL);
      INSERT INTO password_finds VALUES ('d', 't1', NULL);
      INSERT INTO password_notice VALUES (1, 7, NULL);
      INSERT INTO document_types VALUES ('d', 'Quote', 'model', 't1');
      INSERT INTO accounts VALUES ('b', 'simplefin', 'Checking', 'USD', 'home', NULL, NULL)`)
    expect(new Set(seen).size).toBe(1)
    const doings = [
      "INSERT INTO conversation_turns VALUES ('2', 'c', 2, 'user', 'What is due?', 't2', '[]')",
      `INSERT INTO uploads VALUES ('u', '${"a".repeat(64)}', 'a.pdf', 'application/pdf', 1, 'failed', 'x', 'e', 't2')`,
      "INSERT INTO collections VALUES ('c', 'Papers', 't2', NULL)",
      "UPDATE collections SET name = 'Bills'",
      "INSERT INTO collection_members VALUES ('c', 'd', 't2', NULL)",
      `UPDATE extractions SET fields_json = '{"a":{"value":1,"confirmed_at":"t2"},"b":{"value":2}}'`,
      `UPDATE extractions SET fields_json = '{"a":{"value":1,"confirmed_at":"t2"},"b":{"value":2,"confirmed_at":"t2"}}'`,
      "INSERT INTO profile_history (at, field) VALUES ('t2', 'signature')",
      "INSERT INTO mail_sender_marks VALUES ('news@example.com', 't2')",
      "INSERT INTO message_clears VALUES ('c', 't2', 1, '[]')",
      "UPDATE message_clears SET through_at = 't3'",
      "INSERT INTO catch_up_groups VALUES ('news', NULL, 0, NULL)",
      "UPDATE catch_up_groups SET name = 'Newsletters'",
      "INSERT INTO catch_up_senders VALUES ('news@example.com', 'news', 't2')",
      "UPDATE password_finds SET seen_at = 't2'",
      "UPDATE password_notice SET off_at = 't2'",
      "INSERT INTO ask_leanings_reset VALUES (1, 't2')",
      "UPDATE document_types SET type = 'Bill', source = 'user', set_at = 't2'",
      "UPDATE document_types SET type = 'Tax bill', set_at = 't3'",
      "UPDATE accounts SET entity_id = 'home' WHERE id = 'a'",
      "INSERT INTO entities VALUES ('work', 'company', 'Work', 'work', 't2')",
      "UPDATE accounts SET entity_id = 'work' WHERE id = 'b'",
      "UPDATE accounts SET entity_id = 'work' WHERE id = 'a'",
      "UPDATE accounts SET entity_id = 'home' WHERE id = 'b'",
    ]
    for (const doing of doings) then(doing)
    expect(new Set(seen).size).toBe(1 + doings.length)
    expect(seen.join()).not.toContain("Bills")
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
    // With a backup's mark the gate would let go of what waits and sign everybody out.
    const back = new DatabaseSync(path, { readOnly: true })
    expect(back.prepare("PRAGMA application_id").get()).toEqual({
      application_id: 0,
    })
    back.close()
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

  it("needs room for a copy, and twice as much again for a migration, of what is there", () => {
    writeFileSync(path, "x".repeat(1_000))
    writeFileSync(`${path}-wal`, "x".repeat(200))
    writeFileSync(join(dir, "other.db"), "x".repeat(30))
    expect(
      roomForDatabases([path, join(dir, "other.db"), join(dir, "none.db")])
    ).toBe(3 * 1_230)
  })

  it("asks the disk to share the blocks of the copy, which then needs no room", () => {
    change(GATE)
    const was = databaseState(path)
    saveDatabase(path, copy)
    vi.mocked(copyFileSync).mockClear()
    restoreDatabase(path, copy, was)
    expect(vi.mocked(copyFileSync).mock.calls).toEqual([
      [copy, join(dir, ".eido-restore.tmp"), constants.COPYFILE_FICLONE],
    ])
  })

  it("gives up what the new version left before the copy, when both do not fit", () => {
    change(GATE)
    chmodSync(path, 0o640)
    const was = databaseState(path)
    saveDatabase(path, copy)
    change("DELETE FROM notes; PRAGMA user_version = 5")
    const real = vi.mocked(copyFileSync).getMockImplementation()
    const full = (_: unknown, to: unknown) => {
      writeFileSync(String(to), "half")
      if (existsSync(path))
        throw Object.assign(new Error("full"), { code: "ENOSPC" })
      rmSync(String(to))
      real?.(copy, String(to))
    }
    vi.mocked(copyFileSync).mockImplementationOnce(full)
    vi.mocked(copyFileSync).mockImplementationOnce(full)
    restoreDatabase(path, copy, was)
    expect(databaseState(path)).toEqual(was)
    expect(rows(path)).toEqual(["one"])
    expect(statSync(path).mode & 0o777).toBe(0o640)
    // Any other failure leaves the database that is there alone.
    vi.mocked(copyFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("no answer"), { code: "EIO" })
    })
    expect(() => restoreDatabase(path, copy, was)).toThrow("no answer")
    expect(rows(path)).toEqual(["one"])
  })

  it("leaves nothing half done behind when it cannot be put back", () => {
    change(GATE)
    const open = new DatabaseSync(path)
    open.exec("INSERT INTO notes VALUES ('only in the log')")
    const before = databaseState(path)
    const files = readdirSync(dir)
    expect(files).toContain("live.db-wal")
    expect(() => restoreDatabase(path, join(dir, "gone.db"), before)).toThrow(
      "is gone"
    )
    // Without a copy, what is there is all there is, with its log of changes.
    expect(readdirSync(dir)).toEqual(files)
    open.close()
    expect(rows(path)).toEqual(["one", "only in the log"])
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
      clean: join(dir, "gate", "eido-clean.db"),
      "stand-ins": join(dir, "gate", "eido-stand-ins.db"),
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
    // Written one way, whatever the setting looks like: the journal takes no other.
    const at2 = (path: string) =>
      databasePaths({
        processes: [
          { name: "gate", env: { EIDO_GATE_DATA_DIR: path } },
          { name: "core", env: { EIDO_DATA_DIR: join(dir, "core") } },
        ],
      })["gate"]
    expect(at2(`${dir}/x/..//gate/`)).toBe(join(dir, "gate", "eido-control.db"))
    expect(() => at2("gate")).toThrow("needs a whole path")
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

/** A disk of `kilobytes` of its own at `$1`, without root: only Linux has it, where it is allowed. */
const onSmallDisk = (kilobytes: number, args: readonly string[]) =>
  spawnSync(
    "unshare",
    [
      "--user",
      "--map-root-user",
      "--mount",
      "sh",
      "-c",
      `mount -t tmpfs -o size=${String(kilobytes)}k small "$1" && shift && exec "$@"`,
      "sh",
      dir,
      ...args,
    ],
    { encoding: "utf8" }
  )
const smallDisks =
  spawnSync("unshare", ["-Urm", "sh", "-c", "mount -t tmpfs small /mnt"])
    .status === 0

describe.runIf(smallDisks)("a disk with room for two of three", () => {
  it("still gets the database back", () => {
    const script = `
      import { statfsSync, statSync } from "node:fs"
      import { DatabaseSync } from "node:sqlite"
      const { databaseState, restoreDatabase, saveDatabase } =
        await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "databases.ts")).href)})
      const [path, copy] = [process.argv[1] + "/live.db", process.argv[1] + "/backup/live.db"]
      const live = new DatabaseSync(path)
      live.exec("CREATE TABLE notes (text TEXT); PRAGMA user_version = 4")
      const add = live.prepare("INSERT INTO notes VALUES (?)")
      for (let row = 0; row < 1000; row++) add.run("x".repeat(1000))
      live.close()
      const was = databaseState(path)
      saveDatabase(path, copy)
      const changed = new DatabaseSync(path)
      changed.exec("PRAGMA user_version = 5")
      changed.close()
      const { bavail, bsize } = statfsSync(process.argv[1])
      restoreDatabase(path, copy, was)
      const db = new DatabaseSync(path, { readOnly: true })
      const { n } = db.prepare("SELECT sum(length(text)) AS n FROM notes").get()
      console.log(JSON.stringify({ third: bavail * bsize > statSync(copy).size, n, now: databaseState(path).schema }))`
    const done = onSmallDisk(3_000, [
      process.execPath,
      "--disable-warning=ExperimentalWarning",
      "--import",
      pathToFileURL(join(import.meta.dirname, "..", "ts-hooks.ts")).href,
      "--input-type=module",
      "-e",
      script,
      dir,
    ])
    expect(done.stderr).toBe("")
    // A third one did not fit beside the two.
    expect(JSON.parse(done.stdout)).toEqual({
      third: false,
      n: 1_000_000,
      now: "4",
    })
  })
})

describe.runIf(smallDisks)("a disk without any room", () => {
  it("lets a runner take the lock, and makes none think that another one is at work", () => {
    const script = `
      import { closeSync, openSync, writeSync } from "node:fs"
      const { lockHeld, takeLock } =
        await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "databases.ts")).href)})
      const lock = process.argv[1] + "/lock"
      takeLock(lock)?.()
      const rest = openSync(process.argv[1] + "/rest", "w")
      try { for (;;) writeSync(rest, "x".repeat(512)) } catch {}
      closeSync(rest)
      let said = "taken"
      try { const release = takeLock(lock, 0); if (release === undefined) said = "held"; release?.() } catch (error) { said = String(error) }
      console.log(JSON.stringify({ said, held: lockHeld(lock) }))`
    const done = onSmallDisk(200, [
      process.execPath,
      "--disable-warning=ExperimentalWarning",
      "--import",
      pathToFileURL(join(import.meta.dirname, "..", "ts-hooks.ts")).href,
      "--input-type=module",
      "-e",
      script,
      dir,
    ])
    expect(done.stderr).toBe("")
    const { said, held } = JSON.parse(done.stdout) as {
      said: string
      held: boolean
    }
    expect(said).toBe("taken")
    expect(held).toBe(false)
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

  it("is not taken for held when it cannot be taken for another reason", () => {
    const lock = join(dir, "lock")
    writeFileSync(lock, "this is no lock, however long it goes on")
    expect(() => takeLock(lock, 0)).toThrow()
    expect(lockHeld(lock)).toBe(false)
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
