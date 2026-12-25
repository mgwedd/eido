// The databases during an update: which there are, what is in them, a consistent copy, and putting
// the copy back. Everything here runs while nothing of eido does, and every step can be cut off by
// a power cut and done again.
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { GATE_AUDIT_READ_ACTIONS, type GateAuditAction } from "@eido/schemas"

import { CONTROL_DB_FILE, DATA_DB_FILE } from "../backup/config.ts"
import { copyDatabase } from "../backup/copy-database.ts"
import type { ProcessName, ProcessSpec } from "../stack/config.ts"
import { isFull, syncPath } from "./files.ts"
import type { DatabaseState } from "./journal.ts"

export type Database = {
  /** Names its copy and its entry in the journal. */
  name: string
  /** The process that opens it, and the variable that says in which directory. */
  of: ProcessName
  dir: string
  file: string
  /** The files that hold its migrations. A change in one is taken for a new migration. */
  migrations: readonly string[]
}

/**
 * Every database an update copies, tries and puts back. A later one is one more line. The file may
 * be missing, before the version that makes it has run or for good: going back then removes the one
 * the new version made. Its schema version is read from the file itself (`databaseState`).
 */
// prettier-ignore
export const DATABASES: readonly Database[] = [
  { name: "gate", of: "gate", dir: "EIDO_GATE_DATA_DIR", file: CONTROL_DB_FILE, migrations: ["packages/gate/src/internal/control-db.ts"] },
  { name: "core", of: "core", dir: "EIDO_DATA_DIR", file: DATA_DB_FILE, migrations: ["packages/core/src/index/schema.ts", "packages/core/src/ledger/migration.ts"] },
]

/** Where each database is, by name. */
export const databasePaths = (
  config: { processes: readonly Pick<ProcessSpec, "name" | "env">[] },
  list: readonly Database[] = DATABASES
): Record<string, string> =>
  Object.fromEntries(
    list.map(({ name, of, dir, file }) => {
      const at = config.processes.find((spec) => spec.name === of)?.env[dir]
      if (at === undefined) throw new Error(`no ${name} data directory`)
      return [name, join(at, file)]
    })
  )

/**
 * The room an update needs for the databases at `paths` beside what they take up now: a copy of
 * each, and as much again for what a migration writes next to it.
 */
export const roomForDatabases = (paths: readonly string[]): number =>
  2 *
  paths
    .flatMap((path) => [path, `${path}-wal`])
    .reduce(
      (sum, path) =>
        sum + (statSync(path, { throwIfNoEntry: false })?.size ?? 0),
      0
    )

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined

/**
 * How core keeps what the owner took out of sight there: an uploaded file, a document in a
 * collection, a collection. The gate's audit log holds none of it. A conversation is not here,
 * because core cannot delete one.
 */
const HIDDEN: readonly { table: string; sql: string }[] = [
  {
    table: "document_heads",
    sql: "SELECT count(*) AS n, max(updated_at) AS at FROM document_heads WHERE source = 'upload' AND sha256 IS NULL",
  },
  {
    table: "collection_members",
    sql: "SELECT count(removed_at) AS n, max(removed_at) AS at FROM collection_members",
  },
  {
    table: "collections",
    sql: "SELECT count(archived_at) AS n, max(archived_at) AS at FROM collections",
  },
]

/** One text that differs once the owner hid something more; undefined in a database that has none of it. */
function hiddenIn(db: DatabaseSync): string | undefined {
  const marks = HIDDEN.flatMap(({ table, sql }) => {
    if (!hasTable(db, table)) return []
    try {
      const { n, at } = db.prepare(sql).get() ?? {}
      return [`${String(n)}:${String(at ?? "")}`]
    } catch {
      // A newer version keeps it in another way, and an update never fails over that.
      return []
    }
  })
  return marks.length === 0 ? undefined : marks.join(" ")
}

/**
 * The schema version of the database at `path`, the newest row of its audit log if it has one, and
 * what the owner took out of sight if it holds that.
 */
export function databaseState(path: string): DatabaseState {
  if (!existsSync(path)) return { path, there: false, schema: "0" }
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 })
  try {
    const index = Number(
      db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0
    )
    // Core's ledger counts its versions in a table of its own (packages/core/src/ledger).
    const ledger = hasTable(db, "ledger_schema")
      ? `.${String(Number(db.prepare("SELECT version FROM ledger_schema").get()?.["version"] ?? 0))}`
      : ""
    const row = hasTable(db, "audit_log")
      ? db
          .prepare(
            "SELECT seq, detail_hash, prev_hash FROM audit_log ORDER BY seq DESC LIMIT 1"
          )
          .get()
      : undefined
    const hidden = hiddenIn(db)
    return {
      path,
      there: true,
      schema: `${String(index)}${ledger}`,
      ...(row === undefined
        ? {}
        : {
            head: [row["seq"], row["detail_hash"], row["prev_hash"]].join(":"),
          }),
      ...(hidden === undefined ? {} : { hidden }),
    }
  } finally {
    db.close()
  }
}

/** What a start writes in the audit log by itself: that it read its rules, and how the keychain was. */
const STARTING: readonly GateAuditAction[] = [
  "policy.loaded",
  "policy.rejected",
  "policy.sensitivity.rejected",
  "owner_config.loaded",
  "owner_config.rejected",
  "control.keychain_locked",
  "control.keychain_lock_cleared",
]

/**
 * What an eido that nobody touched writes: a start's own rows, and the background reads that went
 * well. Those are exact names, never prefixes: they changed nothing outside this Mac and nothing the
 * owner decided, and the version before reads the same things again. A read that was refused or
 * failed has another name and counts, because it can turn a connector off.
 */
const BY_ITSELF: ReadonlySet<string> = new Set([
  ...STARTING,
  ...GATE_AUDIT_READ_ACTIONS,
])

/** Moves a proposal from one state to the next, whoever does it. */
const STEP: GateAuditAction = "intent.transition"

/**
 * Whether eido writes such a row by itself. That includes a waiting proposal it lets go: the way to
 * do it is gone, the to-do is like that already, or the owner's rules had closed it. As `system` the
 * gate can do nothing else to a proposal (`EDGES` in its intents.ts), so nothing ran and nobody
 * decided; to the version before it waits again, and that one lets it go or asks.
 */
const byItself = (action: string, actor: string): boolean =>
  BY_ITSELF.has(action) || (action === STEP && actor === "system")

/**
 * Whether the audit log at `path` still holds `head`, with nothing after it but what eido writes by
 * itself. Then nothing was approved, sent or signed since, and an older copy forgets none of that.
 */
export function nothingDecided(
  path: string,
  head: string | undefined
): boolean {
  if (databaseState(path).head === head) return true
  if (!existsSync(path)) return false
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 })
  try {
    const [seq = "0", ...hashes] = (head ?? "").split(":")
    if (head !== undefined) {
      const row = db
        .prepare("SELECT detail_hash, prev_hash FROM audit_log WHERE seq = ?")
        .get(Number(seq))
      if (
        [row?.["detail_hash"], row?.["prev_hash"]].join(":") !==
        hashes.join(":")
      )
        return false
    }
    return db
      .prepare("SELECT DISTINCT action, actor FROM audit_log WHERE seq > ?")
      .all(Number(seq))
      .every(({ action, actor }) => byItself(String(action), String(actor)))
  } finally {
    db.close()
  }
}

/** Copies the database at `path` to `copy` and checks the copy; writes nothing when there is none. */
export function saveDatabase(path: string, copy: string): void {
  mkdirSync(dirname(copy), { recursive: true, mode: 0o700 })
  if (!existsSync(path)) return
  try {
    copyDatabase(path, copy)
    chmodSync(copy, 0o600)
    syncPath(copy)
    syncPath(dirname(copy))
  } catch (error) {
    // Half a copy on a full disk leaves no room to write down that the update goes back.
    rmSync(copy, { force: true })
    throw error
  }
}

/** The files SQLite keeps beside a database; one left over would be read as part of the old one. */
const BESIDE = ["-wal", "-shm", "-journal"]

/**
 * Puts `copy` in the place of the database at `path`, or removes the database when `was` says there
 * was none. The copy stays where it is, so this can be cut off anywhere and done again.
 */
export function restoreDatabase(
  path: string,
  copy: string,
  was: Pick<DatabaseState, "there">
): void {
  for (const suffix of BESIDE) rmSync(`${path}${suffix}`, { force: true })
  if (!was.there) {
    rmSync(path, { force: true })
    if (existsSync(dirname(path))) syncPath(dirname(path))
    return
  }
  // The copy is private; the database keeps the mode it had when it is still there to ask.
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600
  const temp = join(dirname(path), ".eido-restore.tmp")
  rmSync(temp, { force: true })
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // On a Mac's own disk (APFS) this shares the copy's blocks and needs no room of its own.
  const duplicate = () => {
    copyFileSync(copy, temp, constants.COPYFILE_FICLONE)
  }
  try {
    try {
      duplicate()
    } catch (error) {
      if (!isFull(error)) throw error
      // What the new version left at `path` is thrown away in any case. It takes about the room
      // that is missing, and the copy is whole: it was checked when it was made.
      rmSync(temp, { force: true })
      rmSync(path, { force: true })
      duplicate()
    }
    chmodSync(temp, mode)
    syncPath(temp)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  syncPath(dirname(path))
}

/**
 * The runner's lock. A transaction that is never ended holds a lock of the operating system on the
 * file, so it is gone the moment the process is, however it ends: no lock of a dead runner is ever
 * left, and no process number has to be guessed about.
 */
export function takeLock(
  path: string,
  waitMs = 5_000
): (() => void) | undefined {
  const db = new DatabaseSync(path, { timeout: waitMs })
  try {
    db.exec("BEGIN EXCLUSIVE")
  } catch {
    db.close()
    return undefined
  }
  return () => db.close()
}

/** Whether a runner holds the lock now. Asks with a lock that any number of others can share. */
export function lockHeld(path: string): boolean {
  if (!existsSync(path)) return false
  const db = new DatabaseSync(path, { readOnly: true, timeout: 0 })
  try {
    db.prepare("SELECT count(*) FROM sqlite_master").get()
    return false
  } catch {
    return true
  } finally {
    db.close()
  }
}
