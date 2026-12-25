import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction, GateAuditActor } from "@eido/schemas"

const GENESIS_HASH = "0".repeat(64)
const HEX64 = /^[0-9a-f]{64}$/

/**
 * Refuses an actor Activity does not know. Only a caller that has nothing narrower than `string`
 * (`setPolicyOverrides`) passes unchecked; type an actor as `GateAuditActor`, never as `string`.
 */
type KnownActor<Actor extends string> = string extends Actor
  ? Actor
  : Actor & GateAuditActor

export type AuditEntry<Actor extends string = GateAuditActor> = {
  /** One of the actors Activity knows (`gate-audit-actor.schema.json` in `@eido/schemas`). */
  actor: KnownActor<Actor>
  /** One of the actions Activity has words for (`gate-audit-actions.ts` in `@eido/schemas`). */
  action: GateAuditAction
  target: string
  detailHash: string
  ts?: string
}

export type VerifyResult =
  | { ok: true; rows: number }
  | {
      ok: false
      brokenAtSeq: number
      reason: "prev_hash_mismatch" | "seq_gap" | "bad_genesis" | "head_mismatch"
    }

type Row = {
  seq: number
  ts: string
  actor: string
  action: string
  target: string
  detail_hash: string
  prev_hash: string
}

function rowHash(r: Row): string {
  const payload = JSON.stringify([
    r.seq,
    r.ts,
    r.actor,
    r.action,
    r.target,
    r.detail_hash,
    r.prev_hash,
  ])
  return createHash("sha256").update(payload, "utf8").digest("hex")
}

function toRow(raw: Record<string, unknown>): Row {
  return {
    seq: Number(raw["seq"]),
    ts: String(raw["ts"]),
    actor: String(raw["actor"]),
    action: String(raw["action"]),
    target: String(raw["target"]),
    detail_hash: String(raw["detail_hash"]),
    prev_hash: String(raw["prev_hash"]),
  }
}

/** The row hash of the audit row at `seq`, or undefined when there is none. */
export function auditRowHash(
  db: DatabaseSync,
  seq: number
): string | undefined {
  const row = db.prepare("SELECT * FROM audit_log WHERE seq = ?").get(seq)
  return row === undefined ? undefined : rowHash(toRow(row))
}

/**
 * Appends one row to the hash chain. Takes only a hash of the detail, never the detail.
 * Runs in its own write transaction, or in a SAVEPOINT when the caller already has one open.
 */
export function append<Actor extends string>(
  db: DatabaseSync,
  entry: AuditEntry<Actor>
): { seq: number; rowHash: string } {
  if (!HEX64.test(entry.detailHash)) {
    throw new Error("detailHash must be 64 lowercase hex characters")
  }
  const nested = db.isTransaction
  db.exec(nested ? "SAVEPOINT audit_append" : "BEGIN IMMEDIATE")
  try {
    const last = db
      .prepare("SELECT * FROM audit_log ORDER BY seq DESC LIMIT 1")
      .get()
    const prev = last === undefined ? undefined : toRow(last)
    const row: Row = {
      seq: prev === undefined ? 1 : prev.seq + 1,
      ts: entry.ts ?? new Date().toISOString(),
      actor: entry.actor,
      action: entry.action,
      target: entry.target,
      detail_hash: entry.detailHash,
      prev_hash: prev === undefined ? GENESIS_HASH : rowHash(prev),
    }
    db.prepare(
      "INSERT INTO audit_log (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      row.seq,
      row.ts,
      row.actor,
      row.action,
      row.target,
      row.detail_hash,
      row.prev_hash
    )
    db.exec(nested ? "RELEASE audit_append" : "COMMIT")
    return { seq: row.seq, rowHash: rowHash(row) }
  } catch (error) {
    db.exec(
      nested ? "ROLLBACK TO audit_append; RELEASE audit_append" : "ROLLBACK"
    )
    throw error
  }
}

/** What this connection has seen of the database: any write to it changes one of these. */
export type DatabaseMark = { data: number; schema: number; own: number }

const pragma = (db: DatabaseSync, name: string): number =>
  Number(db.prepare(`PRAGMA ${name}`).get()?.[name])

/**
 * Where the database stands. `data` moves when another connection commits, `schema` when a table
 * or a trigger changes, and `own` with every row this connection writes.
 */
export function databaseMark(db: DatabaseSync): DatabaseMark {
  return {
    data: pragma(db, "data_version"),
    schema: pragma(db, "schema_version"),
    own: Number(db.prepare("SELECT total_changes() AS own").get()?.["own"]),
  }
}

/** The part of the log a full walk has verified: up to this row, by this row's hash. */
type VerifiedPart = Pick<DatabaseMark, "data" | "schema"> & {
  seq: number
  hash: string
}

const verifiedParts = new WeakMap<DatabaseSync, VerifiedPart>()

/** Whether this connection cannot rewrite a row: the triggers that refuse it are in place. */
const appendOnly = (db: DatabaseSync): boolean =>
  Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('audit_log_no_update', 'audit_log_no_delete')"
      )
      .get()?.["n"]
  ) === 2

/**
 * Whether the whole chain holds, for a read that rests on it. The rows this process has walked are
 * not walked again while no other connection has written: it can only have added rows itself, so
 * only those are checked, from the last one known. Any commit from elsewhere, and any change to a
 * table or trigger, makes it walk everything. `verifyChain` always does.
 */
export function chainHolds(db: DatabaseSync): boolean {
  const { data, schema } = databaseMark(db)
  const last = db
    .prepare("SELECT * FROM audit_log ORDER BY seq DESC LIMIT 1")
    .get()
  if (last === undefined) return true
  const newest = toRow(last)
  const known = verifiedParts.get(db)
  const from =
    known?.data === data &&
    known.schema === schema &&
    // An append that was rolled back leaves another row, or none, where the known one was.
    auditRowHash(db, known.seq) === known.hash
      ? known
      : undefined
  if (from !== undefined && from.seq === newest.seq) return true
  if (!walkChain(db, from === undefined ? {} : { from }).ok) {
    verifiedParts.delete(db)
    return false
  }
  if (appendOnly(db))
    verifiedParts.set(db, {
      data,
      schema,
      seq: newest.seq,
      hash: rowHash(newest),
    })
  return true
}

/** The row before the `last` rows of the log, or nothing when the log is no longer than that. */
function rowBefore(
  db: DatabaseSync,
  last: number
): Pick<VerifiedPart, "seq" | "hash"> | undefined {
  const head = db.prepare("SELECT max(seq) AS seq FROM audit_log").get()
  const seq = Number(head?.["seq"] ?? 0) - last
  const hash = seq > 0 ? auditRowHash(db, seq) : undefined
  return hash === undefined ? undefined : { seq, hash }
}

/**
 * Walks the chain from seq 1, or its `last` rows only, each against the row before it.
 * `expectedHead` is the rowHash `append` returned for the newest row.
 */
export function verifyChain(
  db: DatabaseSync,
  { expectedHead, last }: { expectedHead?: string; last?: number } = {}
): VerifyResult {
  const from = last === undefined ? undefined : rowBefore(db, last)
  return walkChain(db, { expectedHead, from })
}

function walkChain(
  db: DatabaseSync,
  {
    expectedHead,
    from = { seq: 0, hash: GENESIS_HASH },
  }: { expectedHead?: string; from?: Pick<VerifiedPart, "seq" | "hash"> }
): VerifyResult {
  let count = 0
  let expectedPrev = from.hash
  let expectedSeq = from.seq + 1
  let lastHash = from.hash
  let lastSeq = from.seq
  for (const raw of db
    .prepare("SELECT * FROM audit_log WHERE seq > ? ORDER BY seq ASC")
    .iterate(from.seq)) {
    const row = toRow(raw)
    if (row.seq !== expectedSeq)
      return { ok: false, brokenAtSeq: row.seq, reason: "seq_gap" }
    if (row.prev_hash !== expectedPrev) {
      return {
        ok: false,
        brokenAtSeq: row.seq,
        reason: row.seq === 1 ? "bad_genesis" : "prev_hash_mismatch",
      }
    }
    lastHash = rowHash(row)
    lastSeq = row.seq
    expectedPrev = lastHash
    expectedSeq++
    count++
  }
  if (expectedHead !== undefined && expectedHead !== lastHash) {
    return { ok: false, brokenAtSeq: lastSeq, reason: "head_mismatch" }
  }
  return { ok: true, rows: count }
}
