import type { DatabaseSync } from "node:sqlite"
import { append, chainHolds } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { captureNarrowing } from "./control-checkpoint"

// What the owner closed since they last signed a setting (ADR 0023). Opening access takes the
// passkey and closing never does, so a change that only takes away is kept here without a
// signature, one whole value per target. A row can never be worth more than the signature under
// it: whoever reads one checks again that it lets through no more than what was signed, the
// control checkpoint covers the rows, and signing the setting again deletes its row
// (control-approvals.ts). The routines are kept the same way (ADR 0026). They open nothing, since
// each step is decided by the rules when it runs, so no signature is ever under theirs.

/** What a target's rows are called in the log: a changed routine is no access taken away. */
const actionOf = (target: string) =>
  target === "routines" ? "routines.changed" : "access.narrowed"

/** A stored narrowing that is not the one the gate last wrote, so its setting cannot be trusted. */
export class NarrowingUnverified extends Error {
  constructor(target: string) {
    super(`what was closed on ${target} cannot be verified`)
    this.name = "NarrowingUnverified"
  }
}

const detail = (settingsHash: string, baseApprovalId: string | undefined) =>
  payloadHash({ settingsHash, baseApprovalId: baseApprovalId ?? null })

/** The newest used signature on a setting. */
export function latestSignature(
  db: DatabaseSync,
  target: string
): { id: string; auditSeq: number } | undefined {
  const row = db
    .prepare(
      "SELECT id, audit_seq FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
    )
    .get(target)
  return row === undefined
    ? undefined
    : { id: String(row["id"]), auditSeq: Number(row["audit_seq"]) }
}

/**
 * Stores `value` as what is left of a setting. The caller holds a `narrowing` control transaction
 * and has checked that the value opens nothing against what is in force.
 */
export function storeNarrowing(
  db: DatabaseSync,
  target: string,
  value: unknown
): void {
  const hash = payloadHash(value)
  const base = latestSignature(db, target)?.id
  const { seq } = append(db, {
    actor: "owner",
    action: actionOf(target),
    target,
    detailHash: detail(hash, base),
  })
  db.prepare(
    `INSERT INTO control_narrowed (target, payload_json, payload_hash, base_approval_id, audit_seq) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(target) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, base_approval_id = excluded.base_approval_id, audit_seq = excluded.audit_seq`
  ).run(target, canonicalize(value), hash, base ?? null, seq)
  captureNarrowing(db, {
    target,
    payloadHash: hash,
    baseApprovalId: base ?? null,
    auditSeq: seq,
  })
}

/** What a stored text holds, or undefined when it is no JSON, which no value of the gate's is. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * What the owner closed on a setting since they signed it, or undefined. Throws when the row is
 * not the newest one the gate wrote for this signature, a deleted row included: ignoring it would
 * open again what the owner closed.
 */
export function storedNarrowing(db: DatabaseSync, target: string): unknown {
  const signed = latestSignature(db, target)
  const row = db
    .prepare(
      "SELECT payload_json, payload_hash, base_approval_id, audit_seq FROM control_narrowed WHERE target = ?"
    )
    .get(target)
  const written = db
    .prepare(
      "SELECT seq, detail_hash FROM audit_log WHERE action = ? AND target = ? AND seq > ? ORDER BY seq DESC LIMIT 1"
    )
    .get(actionOf(target), target, signed?.auditSeq ?? 0)
  if (row === undefined && written === undefined) return undefined
  if (
    row === undefined ||
    written === undefined ||
    row["audit_seq"] !== written["seq"] ||
    row["base_approval_id"] !== (signed?.id ?? null)
  )
    throw new NarrowingUnverified(target)
  const text = String(row["payload_json"])
  const value = parsed(text)
  if (value === undefined) throw new NarrowingUnverified(target)
  const hash = payloadHash(value)
  if (
    canonicalize(value) !== text ||
    hash !== row["payload_hash"] ||
    written["detail_hash"] !== detail(hash, signed?.id) ||
    !chainHolds(db)
  )
    throw new NarrowingUnverified(target)
  return value
}
