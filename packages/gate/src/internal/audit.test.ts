import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, StatementSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { gateAuditActionLabel } from "@eido/schemas"
import { append, chainHolds, verifyChain } from "./audit"
import { openControlDb } from "./control-db"

const EMPTY = createHash("sha256").update("").digest("hex")
const dirs: string[] = []
const open: DatabaseSync[] = []
afterEach(() => {
  // Windows cannot remove a file SQLite still holds open, so close every handle first.
  for (const db of open.splice(0)) db.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function fileDb(): { db: DatabaseSync; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "eido-audit-"))
  dirs.push(dir)
  const path = join(dir, "eido-control.db")
  const db = openControlDb(path)
  open.push(db)
  return { db, path }
}
function add(db: DatabaseSync, n: number) {
  let last = { seq: 0, rowHash: "" }
  for (let i = 0; i < n; i++) {
    last = append(db, {
      actor: "system",
      action: "things.read.lists",
      target: `id-${i + 1}`,
      detailHash: EMPTY,
    })
  }
  return last
}
function tamper(path: string, sql: string) {
  const raw = new DatabaseSync(path)
  raw.exec("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete")
  raw.exec(sql)
  raw.close()
}

describe("audit chain", () => {
  it("verifies an empty log", () => {
    expect(verifyChain(openControlDb(":memory:"))).toEqual({
      ok: true,
      rows: 0,
    })
  })

  it("verifies 100 appended rows with sequential seq", () => {
    const db = openControlDb(":memory:")
    expect(add(db, 100).seq).toBe(100)
    expect(verifyChain(db)).toEqual({ ok: true, rows: 100 })
  })

  it("takes only an action Activity has words for", () => {
    const db = openControlDb(":memory:")
    const entry = {
      actor: "system" as const,
      target: "c",
      detailHash: EMPTY,
    }
    // The typecheck fails here when `append` accepts an action with no label, and at the caller
    // when a new action is written without adding one to `gate-audit-actions.ts`.
    // @ts-expect-error: a new read has no label yet
    append(db, { ...entry, action: "things.read.trash" })
    append(db, { ...entry, action: "things.read.lists.failed.timeout" })
    expect(
      db
        .prepare("SELECT action FROM audit_log ORDER BY seq")
        .all()
        .map((row) => gateAuditActionLabel(String(row["action"])))
    ).toEqual([undefined, "Couldn't read Things lists"])
  })

  it("takes only an actor Activity knows", () => {
    const db = openControlDb(":memory:")
    const entry = {
      action: "connector.connected",
      target: "mail",
      detailHash: EMPTY,
    } as const
    // The typecheck fails here when `append` accepts an actor Activity does not know.
    // @ts-expect-error: the owner at the Mac is `owner`
    append(db, { ...entry, actor: "admin" })
    append(db, { ...entry, actor: "owner" })
    expect(
      db
        .prepare("SELECT actor FROM audit_log ORDER BY seq")
        .all()
        .map((row) => row["actor"])
    ).toEqual(["admin", "owner"])
  })

  it("uses the given ts", () => {
    const db = openControlDb(":memory:")
    append(db, {
      actor: "system",
      action: "execute",
      target: "c",
      detailHash: EMPTY,
      ts: "2026-01-01T00:00:00.000Z",
    })
    expect(db.prepare("SELECT ts FROM audit_log").get()?.["ts"]).toBe(
      "2026-01-01T00:00:00.000Z"
    )
  })

  it("invariant: tampering with an audit row breaks the chain", () => {
    const { db, path } = fileDb()
    add(db, 10)
    tamper(path, "UPDATE audit_log SET target = 'evil' WHERE seq = 5")
    expect(verifyChain(db)).toEqual({
      ok: false,
      brokenAtSeq: 6,
      reason: "prev_hash_mismatch",
    })
  })

  it("detects a deleted middle row as seq_gap", () => {
    const { db, path } = fileDb()
    add(db, 10)
    tamper(path, "DELETE FROM audit_log WHERE seq = 5")
    expect(verifyChain(db)).toEqual({
      ok: false,
      brokenAtSeq: 6,
      reason: "seq_gap",
    })
  })

  it("detects a bad genesis", () => {
    const { db, path } = fileDb()
    add(db, 3)
    tamper(
      path,
      "UPDATE audit_log SET prev_hash = '" + "1".repeat(64) + "' WHERE seq = 1"
    )
    expect(verifyChain(db)).toEqual({
      ok: false,
      brokenAtSeq: 1,
      reason: "bad_genesis",
    })
  })

  it("invariant: audit chain is append-only and verifies from sequence one", () => {
    const db = openControlDb(":memory:")
    add(db, 5)
    expect(() => db.exec("UPDATE audit_log SET target = 'x'")).toThrow(
      /append-only/
    )
    expect(() => db.exec("DELETE FROM audit_log")).toThrow(/append-only/)
    expect(verifyChain(db)).toEqual({ ok: true, rows: 5 })
  })

  it("commits with the caller's transaction", () => {
    const db = openControlDb(":memory:")
    db.exec("BEGIN")
    add(db, 3)
    db.exec("COMMIT")
    expect(verifyChain(db)).toEqual({ ok: true, rows: 3 })
  })

  it("rolls back with the caller's transaction", () => {
    const db = openControlDb(":memory:")
    add(db, 2)
    db.exec("BEGIN")
    add(db, 3)
    db.exec("ROLLBACK")
    expect(verifyChain(db)).toEqual({ ok: true, rows: 2 })
    expect(add(db, 1).seq).toBe(3)
  })

  it("rolls back only its own savepoint when the insert fails inside a caller transaction", () => {
    const db = openControlDb(":memory:")
    add(db, 1)
    db.exec("BEGIN")
    db.exec("DROP TABLE audit_log")
    expect(() => add(db, 1)).toThrow()
    db.exec("ROLLBACK")
    expect(verifyChain(db)).toEqual({ ok: true, rows: 1 })
  })

  it("leaves no row when a standalone append fails", () => {
    const db = openControlDb(":memory:")
    add(db, 1)
    db.exec("ALTER TABLE audit_log RENAME TO audit_old")
    expect(() => add(db, 1)).toThrow()
    expect(db.isTransaction).toBe(false)
  })

  it("checks expectedHead", () => {
    const { db, path } = fileDb()
    const head = add(db, 5)
    expect(verifyChain(db, { expectedHead: head.rowHash })).toEqual({
      ok: true,
      rows: 5,
    })
    expect(verifyChain(db, { expectedHead: "f".repeat(64) })).toEqual({
      ok: false,
      brokenAtSeq: 5,
      reason: "head_mismatch",
    })
    tamper(path, "UPDATE audit_log SET target = 'evil' WHERE seq = 5")
    expect(verifyChain(db)).toEqual({ ok: true, rows: 5 }) // last row is invisible without a head
    expect(verifyChain(db, { expectedHead: head.rowHash })).toMatchObject({
      ok: false,
      reason: "head_mismatch",
    })
  })

  it("rejects detailHash that is not 64 lowercase hex", () => {
    const db = openControlDb(":memory:")
    for (const bad of [
      "",
      "abc",
      "A".repeat(64),
      "g".repeat(64),
      EMPTY + "0",
    ]) {
      expect(() =>
        append(db, {
          actor: "system",
          action: "execute",
          target: "c",
          detailHash: bad,
        })
      ).toThrow(/detailHash/)
    }
    expect(verifyChain(db)).toEqual({ ok: true, rows: 0 })
  })
})

describe("verifyChain over the last rows only", () => {
  const row = (db: ReturnType<typeof openControlDb>) =>
    append(db, {
      actor: "system",
      action: "policy.loaded",
      target: "permissions",
      detailHash: "0".repeat(64),
    })

  it("sees damage in the last rows, and leaves older damage to the whole walk", () => {
    const db = openControlDb(":memory:")
    for (let n = 0; n < 6; n++) row(db)
    db.exec(
      "DROP TRIGGER audit_log_no_update; UPDATE audit_log SET target = 'edited' WHERE seq = 2"
    )
    expect(verifyChain(db)).toMatchObject({ ok: false, brokenAtSeq: 3 })
    expect(verifyChain(db, { last: 4 })).toMatchObject({
      ok: false,
      brokenAtSeq: 3,
    })
    expect(verifyChain(db, { last: 3 })).toEqual({ ok: true, rows: 3 })
    expect(verifyChain(db, { last: 100 }).ok).toBe(false)
    db.close()
  })

  it("walks a short or empty log whole", () => {
    const db = openControlDb(":memory:")
    expect(verifyChain(db, { last: 3 })).toEqual({ ok: true, rows: 0 })
    row(db)
    expect(verifyChain(db, { last: 3 })).toEqual({ ok: true, rows: 1 })
    db.close()
  })
})

describe("chainHolds", () => {
  /** Where each walk of the log started: 0 is all of it. */
  const walksFrom = () => {
    const iterate = vi.spyOn(StatementSync.prototype, "iterate")
    return () => iterate.mock.calls.splice(0).map(([seq]) => seq)
  }
  afterEach(() => vi.restoreAllMocks())

  it("walks the whole log once, then only what this process added", () => {
    const { db } = fileDb()
    add(db, 50)
    const walks = walksFrom()
    expect(chainHolds(db)).toBe(true)
    expect(chainHolds(db)).toBe(true)
    expect(walks()).toEqual([0])
    add(db, 3)
    expect(chainHolds(db)).toBe(true)
    expect(walks()).toEqual([50])
  })

  it("invariant: walks it all again once another process wrote, and finds what it changed", () => {
    const { db, path } = fileDb()
    add(db, 5)
    expect(chainHolds(db)).toBe(true)
    const walks = walksFrom()
    const other = openControlDb(path)
    add(other, 1)
    other.close()
    expect(chainHolds(db)).toBe(true)
    expect(walks()).toEqual([0])
    tamper(path, "UPDATE audit_log SET target = 'evil' WHERE seq = 2")
    expect(chainHolds(db)).toBe(false)
    expect(chainHolds(db)).toBe(false)
    expect(walks()).toEqual([0, 0])
  })

  it("does not build on a row that was rolled back", () => {
    const { db } = fileDb()
    add(db, 5)
    db.exec("BEGIN")
    add(db, 1)
    expect(chainHolds(db)).toBe(true)
    db.exec("ROLLBACK")
    append(db, {
      actor: "owner",
      action: "access.narrowed",
      target: "other",
      detailHash: EMPTY,
    })
    const walks = walksFrom()
    expect(chainHolds(db)).toBe(true)
    expect(walks()).toEqual([0])
  })

  it("never builds on rows this process could rewrite", () => {
    const { db } = fileDb()
    add(db, 5)
    db.exec("DROP TRIGGER audit_log_no_update")
    expect(chainHolds(db)).toBe(true)
    db.exec("UPDATE audit_log SET target = 'evil' WHERE seq = 2")
    expect(chainHolds(db)).toBe(false)
  })
})
