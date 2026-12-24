// The two databases during an update: what is in them, a consistent copy, and putting the copy
// back. Everything here runs while nothing of eido does, and every step can be cut off by a power
// cut and done again.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import type { GateAuditAction } from "@eido/schemas"

import { copyDatabase } from "../backup/copy-database.ts"
import { syncPath } from "./files.ts"
import type { DatabaseState } from "./journal.ts"

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined

/** The schema version of the database at `path`, and the newest row of its audit log if it has one. */
export function databaseState(path: string): DatabaseState {
  if (!existsSync(path)) return { there: false, schema: "0" }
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
    return {
      there: true,
      schema: `${String(index)}${ledger}`,
      ...(row === undefined
        ? {}
        : {
            head: [row["seq"], row["detail_hash"], row["prev_hash"]].join(":"),
          }),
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
 * Whether the audit log at `path` still holds `head`, with nothing after it but the rows a start
 * writes by itself. Then nothing was approved, sent or signed since, and an older copy forgets nothing.
 */
export function startedOnly(path: string, head: string | undefined): boolean {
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
    const known: readonly string[] = STARTING
    return db
      .prepare("SELECT DISTINCT action FROM audit_log WHERE seq > ?")
      .all(Number(seq))
      .every(({ action }) => known.includes(String(action)))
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
  was: DatabaseState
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
  copyFileSync(copy, temp)
  chmodSync(temp, mode)
  syncPath(temp)
  renameSync(temp, path)
  syncPath(dirname(path))
}

export const sameState = (a: DatabaseState, b: DatabaseState): boolean =>
  a.there === b.there && a.schema === b.schema && a.head === b.head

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
