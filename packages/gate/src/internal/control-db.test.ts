import {
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "./audit"
import { payloadHash } from "./canonical"
import { NEWEST_CONTROL_ROW } from "./control-checkpoint"
import { openControlDb } from "./control-db"
import { MAIL_OPS, auditRows, manifest } from "./test-fixtures"
import { atomically, rehearse } from "./transaction"

// These tests open an on-disk SQLite file. On the windows-latest runner under load that took up to
// 9.4 s (issue #554) while each migration was a durable commit of its own; they now share one.
const DISK_TIMEOUT_MS = 30_000

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "eido-control-"))
  dirs.push(dir)
  return join(dir, "eido-control.db")
}
const version = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()?.["user_version"])

describe("openControlDb", () => {
  it("says what stopped a migration, also after SQLite rolled it back by itself", () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with .call on the database
    const { exec } = DatabaseSync.prototype
    const spy = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql !== "COMMIT") return exec.call(this, sql)
        // What a full disk does.
        exec.call(this, "ROLLBACK")
        throw new Error("database or disk is full")
      })
    try {
      expect(() => openControlDb(tempPath())).toThrow(
        "database or disk is full"
      )
      const db = new DatabaseSync(":memory:")
      expect(() => atomically(db, () => undefined)).toThrow(
        "database or disk is full"
      )
      expect(() =>
        rehearse(db, () => {
          exec.call(db, "ROLLBACK")
          throw new Error("database or disk is full")
        })
      ).toThrow("database or disk is full")
      db.close()
    } finally {
      spy.mockRestore()
    }
  })

  it(
    "creates the schema, enables foreign keys and WAL",
    { timeout: DISK_TIMEOUT_MS },
    () => {
      const db = openControlDb(tempPath())
      expect(version(db)).toBe(38)
      const connectorColumns = db
        .prepare("PRAGMA table_info(connectors)")
        .all()
        .map((row) => row["name"])
      expect(connectorColumns).toEqual(
        expect.arrayContaining([
          "next_attempt_at",
          "last_error",
          "quota_day",
          "quota_requests",
          "probe_started_at",
          "probe_lease_id",
          "health_generation",
          "last_success_at",
          "account_email",
        ])
      )
      expect(db.prepare("PRAGMA foreign_keys").get()?.["foreign_keys"]).toBe(1)
      expect(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"]).toBe(
        "wal"
      )
      db.close()
    }
  )

  it.skipIf(process.platform !== "linux")(
    "lets go of a file it cannot use",
    () => {
      const path = tempPath()
      const held = () =>
        readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).startsWith(path)
          } catch {
            return false
          }
        })
      writeFileSync(path, "not a database")
      expect(() => openControlDb(path)).toThrow("not a database")
      expect(held()).toEqual([])
    }
  )

  it(
    "does not re-run applied migrations on an existing file",
    { timeout: DISK_TIMEOUT_MS },
    () => {
      const path = tempPath()
      const first = openControlDb(path)
      first.exec(
        "INSERT INTO audit_log (ts, actor, action, target, detail_hash, prev_hash) VALUES ('t','a','b','c','" +
          "0".repeat(64) +
          "','" +
          "0".repeat(64) +
          "')"
      )
      first.close()
      const second = openControlDb(path) // re-running migration 1 would throw "table already exists"
      expect(version(second)).toBe(38)
      expect(
        second.prepare("SELECT COUNT(*) AS n FROM audit_log").get()?.["n"]
      ).toBe(1)
      second.close()
    }
  )

  it("leaves the file as it was when one of its migrations fails, with those before it", () => {
    const path = tempPath()
    openControlDb(path).close()
    const older = new DatabaseSync(path)
    // Two steps back, but the table that the last one adds is still there.
    older.exec(
      "DROP TABLE control_narrowed; DROP TABLE access_suggestions_declined; PRAGMA user_version = 33"
    )
    older.close()
    expect(() => openControlDb(path)).toThrow(/tap_approvals already exists/)
    const after = new DatabaseSync(path)
    expect(version(after)).toBe(33)
    expect(
      after
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'control_narrowed'"
        )
        .get()
    ).toBeUndefined()
    after.close()
  })

  it("works with :memory:", () => {
    const db = openControlDb(":memory:")
    expect(version(db)).toBe(38)
    db.close()
  })

  it("keeps one live APNs token per device and ties each token to an enrolled credential", () => {
    const db = openControlDb(":memory:")
    db.exec(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, kind) VALUES ('dev-1', 'k', 0, 't', 'device')"
    )
    const insert = db.prepare(
      "INSERT INTO apns_tokens (id, credential_id, token, created_at, revoked_at) VALUES (?, ?, ?, 't', ?)"
    )
    insert.run("a", "dev-1", "aa", "gone")
    insert.run("b", "dev-1", "bb", null)
    expect(() => insert.run("c", "dev-1", "cc", null)).toThrow(
      /UNIQUE constraint failed/
    )
    expect(() => insert.run("d", "no-such-device", "dd", null)).toThrow(
      /FOREIGN KEY constraint failed/
    )
    db.close()
  })

  it("refuses an approved row without its signature, credential, counter and nonce", () => {
    const db = openControlDb(":memory:")
    expect(() =>
      db.exec(
        "INSERT INTO approvals (intent_id, bundle_hash, decision, decided_at) VALUES ('i', 'h', 'approved', 't')"
      )
    ).toThrow(/CHECK constraint failed/)
    db.close()
  })

  it(
    "disables and audits enabled legacy pins during migration",
    { timeout: DISK_TIMEOUT_MS },
    () => {
      const path = tempPath()
      const legacy = new DatabaseSync(path)
      legacy.exec(`CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail_hash TEXT NOT NULL, prev_hash TEXT NOT NULL);
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TABLE connectors (name TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL, pinned_at TEXT NOT NULL, enabled INTEGER NOT NULL, health TEXT NOT NULL, consecutive_failures INTEGER NOT NULL, drift_json TEXT) STRICT;
      CREATE TABLE intents (id TEXT PRIMARY KEY, edited_from TEXT) STRICT;
      CREATE TABLE credentials (credential_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, sign_count INTEGER NOT NULL CHECK (sign_count >= 0), created_at TEXT NOT NULL, revoked_at TEXT) STRICT;
      PRAGMA user_version = 5;`)
      const mail = manifest("mail", MAIL_OPS)
      legacy
        .prepare(
          "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures) VALUES (?, ?, ?, ?, 1, 'healthy', 0)"
        )
        .run(
          mail.name,
          JSON.stringify(mail),
          payloadHash(mail),
          new Date().toISOString()
        )
      legacy.close()

      const upgraded = openControlDb(path)
      expect(version(upgraded)).toBe(38)
      expect(
        upgraded
          .prepare(
            "SELECT enabled, pin_approval_ref_hash FROM connectors WHERE name = ?"
          )
          .get(mail.name)
      ).toMatchObject({ enabled: 0, pin_approval_ref_hash: null })
      expect(
        upgraded
          .prepare(
            "SELECT last_success_at, account_email FROM connectors WHERE name = ?"
          )
          .get(mail.name)
      ).toEqual({ last_success_at: null, account_email: null })
      expect(auditRows(upgraded)).toEqual([
        expect.objectContaining({
          actor: "system",
          action: "connector.disabled_unsigned",
          target: mail.name,
        }),
      ])
      expect(verifyChain(upgraded).ok).toBe(true)
      upgraded.close()
    }
  )

  it("answers what the gate asks the log most from an index, not by reading the log", () => {
    const db = openControlDb(tempPath())
    const plan = (sql: string, ...values: string[]) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...values)
        .map((row) => String(row["detail"]))
    // An edit of CONTROL_ACTIONS needs a migration that builds `audit_log_control` again.
    expect(plan(NEWEST_CONTROL_ROW)).toEqual([
      "SCAN audit_log USING INDEX audit_log_control",
    ])
    expect(
      plan("SELECT action FROM audit_log WHERE target = ?", "mail")
    ).toEqual([
      "SEARCH audit_log USING COVERING INDEX audit_log_target (target=?)",
    ])
    db.close()
  })
})
