// The databases during an update: which there are, what is in them, a consistent copy, and putting
// the copy back. Everything here runs while nothing of eido does, and every step can be cut off by
// a power cut and done again.
import { createHash } from "node:crypto"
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
import { dirname, isAbsolute, join, normalize } from "node:path"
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
  /**
   * Its copy goes when the update ends, also when the update is stuck and the others are kept: it
   * would hold what the owner deletes from then on.
   */
  brief?: true
}

/**
 * Every database an update copies, tries and puts back. A later one is one more line. The file may
 * be missing, before the version that makes it has run or for good: going back then removes the one
 * the new version made. Its schema version is read from the file itself (`databaseState`).
 *
 * No backup holds the text cleaner's file, and an update still copies it: the version before could
 * neither read a newer form of it nor delete a saved text on its day. Saving or deleting a text is a
 * decision in the audit log, so no copy brings a deleted one back (`nothingDecided`).
 *
 * The list of hidden people is the same: no backup holds it and its copy is brief, so that after the
 * owner starts over nothing says who an earlier stand-in was. Starting over is such a decision, and
 * so is every call of a reader, which is the only way it gets a stand-in: a copy that is put back
 * never gives a number it already has to somebody else.
 */
// prettier-ignore
export const DATABASES: readonly Database[] = [
  { name: "gate", of: "gate", dir: "EIDO_GATE_DATA_DIR", file: CONTROL_DB_FILE, migrations: ["packages/gate/src/internal/control-db.ts"] },
  { name: "clean", of: "gate", dir: "EIDO_GATE_DATA_DIR", file: "eido-clean.db", migrations: ["packages/gate/src/internal/clean/store.ts", "packages/gate/src/internal/sealed.ts"], brief: true },
  { name: "stand-ins", of: "gate", dir: "EIDO_GATE_DATA_DIR", file: "eido-stand-ins.db", migrations: ["packages/gate/src/internal/stand-ins/store.ts", "packages/gate/src/internal/sealed.ts"], brief: true },
  { name: "core", of: "core", dir: "EIDO_DATA_DIR", file: DATA_DB_FILE, migrations: ["packages/core/src/index/schema.ts", "packages/core/src/ledger/migration.ts"] },
]

/**
 * `path` written the one way the journal takes one. Going back writes there, so it has to mean the
 * same place wherever it is read.
 */
export function databasePath(name: string, path: string): string {
  if (!isAbsolute(path))
    throw new Error(`the ${name} database needs a whole path, not ${path}`)
  return normalize(path)
}

/** Where each database is, by name. */
export const databasePaths = (
  config: { processes: readonly Pick<ProcessSpec, "name" | "env">[] },
  list: readonly Database[] = DATABASES
): Record<string, string> =>
  Object.fromEntries(
    list.map(({ name, of, dir, file }) => {
      const at = config.processes.find((spec) => spec.name === of)?.env[dir]
      if (at === undefined) throw new Error(`no ${name} data directory`)
      return [name, databasePath(name, join(at, file))]
    })
  )

/**
 * The room an update needs for the databases at `paths` beside what they take up now: a copy of
 * each, and twice as much again for what a migration that writes one anew keeps next to it.
 */
export const roomForDatabases = (paths: readonly string[]): number =>
  3 *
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

type Mark = { table: string; sql: string }

/**
 * How core keeps what the owner took out of sight there: an uploaded file, a document in a
 * collection, a collection, a memory. The gate's audit log holds none of it. A conversation is not
 * here, because core cannot delete one.
 *
 * A memory that was changed or deleted leaves no trace of its old words, so the mark is over all of
 * them, and a new one changes it too.
 */
const HIDDEN: readonly Mark[] = [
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
  {
    table: "memories",
    sql: "SELECT count(*) AS n, group_concat(at, char(31)) AS at FROM (SELECT id || coalesce(changed_at, '') AS at FROM memories ORDER BY id)",
  },
]

/**
 * What else the owner did that only core wrote down: asked, uploaded, sorted, confirmed, edited or
 * marked as seen. What a sync or the model writes is in none of these, because it comes back alone.
 */
const DID: readonly Mark[] = [
  {
    table: "conversation_turns",
    sql: "SELECT count(*) AS n, max(at) AS at FROM conversation_turns WHERE role = 'user'",
  },
  {
    table: "uploads",
    sql: "SELECT count(*) AS n, max(created_at) AS at FROM uploads",
  },
  {
    table: "collections",
    sql: "SELECT count(*) AS n, group_concat(name, char(31)) AS at FROM (SELECT name FROM collections ORDER BY id)",
  },
  {
    table: "collection_members",
    sql: "SELECT count(*) AS n, max(added_at) AS at FROM collection_members",
  },
  {
    table: "extractions",
    sql: `SELECT total(length(replace(fields_json, '"confirmed_at"', '"confirmed_at" ')) - length(fields_json)) AS n, max(confirmed_at) AS at FROM extractions`,
  },
  {
    table: "document_types",
    sql: "SELECT count(*) AS n, max(set_at) AS at FROM document_types WHERE source = 'user'",
  },
  {
    // A sync gives a new account what this compares with (connectors/simplefin/sync.ts).
    table: "accounts",
    sql: `SELECT count(*) AS n, group_concat(id || '=' || coalesce(entity_id, ''), char(31)) AS at FROM (
      SELECT id, entity_id FROM accounts WHERE entity_id IS NOT coalesce(
        (SELECT entity_id FROM default_entity WHERE id = 1),
        (SELECT min(id) FROM entities HAVING count(*) = 1)
      ) ORDER BY id)`,
  },
  {
    table: "profile_history",
    sql: "SELECT count(*) AS n, max(at) AS at FROM profile_history",
  },
  {
    table: "mail_sender_marks",
    sql: "SELECT count(*) AS n, max(marked_at) AS at FROM mail_sender_marks",
  },
  {
    table: "message_clears",
    sql: "SELECT count(*) AS n, group_concat(at, char(31)) AS at FROM (SELECT chat || through_at || through_rowid AS at FROM message_clears ORDER BY chat)",
  },
  {
    table: "catch_up_groups",
    sql: "SELECT count(*) AS n, group_concat(at, char(31)) AS at FROM (SELECT json_array(id, name, is_on, change_json) AS at FROM catch_up_groups ORDER BY id)",
  },
  {
    table: "catch_up_senders",
    sql: "SELECT count(*) AS n, max(set_at) AS at FROM catch_up_senders",
  },
  {
    table: "password_finds",
    sql: "SELECT count(seen_at) AS n, max(seen_at) AS at FROM password_finds",
  },
  {
    table: "password_notice",
    sql: "SELECT count(off_at) AS n, max(off_at) AS at FROM password_notice",
  },
  {
    table: "ask_leanings_reset",
    sql: "SELECT count(*) AS n, max(reset_at) AS at FROM ask_leanings_reset",
  },
]

/**
 * One short text that differs once the owner did one more of these things; undefined in a database
 * that has none of the tables. A hash, because the journal is no place for the owner's words.
 */
function marksIn(db: DatabaseSync, marks: readonly Mark[]): string | undefined {
  const found = marks.flatMap(({ table, sql }) => {
    if (!hasTable(db, table)) return []
    try {
      const { n, at } = db.prepare(sql).get() ?? {}
      return [`${table}:${String(n)}:${String(at ?? "")}`]
    } catch {
      // A newer version keeps it in another way, and an update never fails over that.
      return []
    }
  })
  return found.length === 0
    ? undefined
    : createHash("sha256").update(found.join("\n")).digest("hex").slice(0, 32)
}

/**
 * The schema version of the database at `path`, the newest row of its audit log if it has one, and
 * what the owner took out of sight or did besides if it holds that.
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
    const hidden = marksIn(db, HIDDEN)
    const did = marksIn(db, DID)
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
      ...(did === undefined ? {} : { did }),
    }
  } finally {
    db.close()
  }
}

/**
 * What an eido that nobody touched writes besides its reads: that it read its rules, how the
 * keychain was, that it was away, and that a connector's sign-in, tools or setup do not fit any
 * more. The version before meets the same and decides it again. A connector whose turning off moves
 * the control checkpoint is not here.
 */
const BY_ITSELF: ReadonlySet<string> = new Set<GateAuditAction>([
  "policy.loaded",
  "policy.rejected",
  "policy.sensitivity.rejected",
  "owner_config.loaded",
  "owner_config.rejected",
  "control.keychain_locked",
  "control.keychain_lock_cleared",
  "connector.rechecked",
  "connector.disabled_auth_failed",
  "connector.disabled_outdated",
  "connector.disabled_drift",
  "connector.drift_changed",
  "grant_revoked",
  "egress_refused",
  // How long eido was away, which an update itself makes it.
  "outage.stopped",
  "outage.mac_restarted",
  "outage.crashed",
  "outage.mac_asleep",
  "outage.relay_unreachable",
])

/** Background reads. They changed nothing outside this Mac, and the version before makes them again. */
const READS: ReadonlySet<string> = new Set(GATE_AUDIT_READ_ACTIONS)
/** How a read ended that brought nothing back. */
const NO_READ = /\.(?:not_found|(?:failed|refused)(?:\..+)?)$/

/**
 * A notification that was sent or not, whatever about. One of a routine that was sent is not among
 * them: core would forget the run and do it again, and the gate that it had told the owner.
 */
const NOTICE =
  /^push\.(?!(?:apns_)?routine_(?:result|not_run)_sent)[a-z_]*(?:sent|failed|gone|refused_egress|unavailable)\b/

/**
 * The gate taking in what core suggests, by who wrote the row. A suggestion that still waits, or
 * was let go, never ran, and nobody decided it: core's database goes back too, so the version
 * before suggests it again. One that was there before the update and lapsed since, approved or not,
 * stands again as it stood ("Lifetimes" in docs/gate-executor.md). The executor moves one on like this only when it never began it; what
 * ran has an `execute` row besides, and what came from outside this Mac has a row that says so.
 * Neither of those is here.
 */
const SUGGESTING: Readonly<Record<string, readonly string[]>> = {
  "intent.proposed": ["data-plane"],
  "intent.transition": ["policy", "system", "executor"],
  "intent.tier_escalated": ["policy"],
  "intent.duplicate_proposal": ["policy"],
} satisfies Partial<Record<GateAuditAction, readonly string[]>>

/** Whether eido writes such a row by itself, so that going back forgets no decision with it. */
const byItself = (action: string, actor: string): boolean =>
  BY_ITSELF.has(action) ||
  READS.has(action.replace(NO_READ, "")) ||
  NOTICE.test(action) ||
  SUGGESTING[action]?.includes(actor) === true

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

/**
 * Copies the database at `path` to `copy` and checks the copy; writes nothing when there is none. It
 * gets no backup's mark: it is put back only when nothing was decided since, so what waited still
 * waits, the owner stays signed in, and the gate and core go back to the same moment together.
 */
export function saveDatabase(path: string, copy: string): void {
  mkdirSync(dirname(copy), { recursive: true, mode: 0o700 })
  if (!existsSync(path)) return
  try {
    copyDatabase(path, copy, { mark: false })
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
  // Asked first: without its copy, what is there now is all there is.
  if (was.there && !existsSync(copy))
    throw new Error(`the copy of ${path} is gone`)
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

/** Whether SQLite refused because another process holds the lock, and for no other reason. */
const isBusy = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  // SQLITE_BUSY, whatever its extended code.
  (error.errcode & 0xff) === 5

/**
 * The runner's lock; undefined while another runner has it. Any other failure, such as a full disk,
 * throws: taken for a runner that is at work, it would leave the update to nobody. A transaction
 * that is never ended holds a lock of the operating system on the file, so it is gone the moment
 * the process is, however it ends: no lock of a dead runner is ever left, and no process number has
 * to be guessed about.
 */
export function takeLock(
  path: string,
  waitMs = 5_000
): (() => void) | undefined {
  const db = new DatabaseSync(path, { timeout: waitMs })
  try {
    // No journal file, which would need room: a full disk may not keep anyone from going back.
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE")
  } catch (error) {
    db.close()
    if (isBusy(error)) return undefined
    throw error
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
  } catch (error) {
    // Whoever is told that nobody runs takes the lock itself before it does anything.
    return isBusy(error)
  } finally {
    db.close()
  }
}
