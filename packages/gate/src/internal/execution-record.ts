import type { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import type { GateAuditAction, Intent } from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { intentBindings, pinnedOperation } from "./connectors"

// What every execution path checks and records the same way: the stored intent against its hash,
// the signed approval, the pinned operation, and the audit row a result is bound to.

export type UpstreamResult = {
  upstreamRef: string | null
  result: unknown
  /** An inverse the transport built from what the item held before. Stored, never returned. */
  inverse?: unknown
}
export type ExecutionResult =
  | { ok: true; upstreamRef: string | null; result: unknown }
  | { ok: false; code: string }

export type Direction = "execute" | "undo"

export type Stored = {
  kind: string
  json: string
  hash: string
  tier: string
  state: string
}

export function readIntent(db: DatabaseSync, id: string): Stored | undefined {
  const row = db.prepare("SELECT * FROM intents WHERE id = ?").get(id)
  if (row === undefined) return undefined
  return {
    kind: String(row["kind"]),
    json: String(row["payload_json"]),
    hash: String(row["payload_hash"]),
    tier: String(row["tier"]),
    state: String(row["state"]),
  }
}

export function parse(text: string): unknown {
  return JSON.parse(text)
}

export function checkedIntent(value: unknown, expectedHash: string): Intent {
  const checked = validateIntent(value)
  if (!checked.ok || payloadHash(checked.value) !== expectedHash) {
    throw new Error("hash_mismatch")
  }
  return checked.value
}

/** The intent a stored row holds, or undefined when the row is not what was proposed. */
export function verifiedIntent(stored: Stored): Intent | undefined {
  try {
    const intent = checkedIntent(parse(stored.json), stored.hash)
    return stored.kind === intent.kind && canonicalize(intent) === stored.json
      ? intent
      : undefined
  } catch {
    return undefined
  }
}

export function auditEvent(
  db: DatabaseSync,
  id: string,
  action: GateAuditAction,
  detail: unknown,
  state?: { from: string; to: string; reason: string | null }
): number {
  const { seq } = append(db, {
    actor: "executor",
    action,
    target: id,
    detailHash: payloadHash(detail),
  })
  if (state !== undefined) {
    db.prepare(
      "INSERT INTO intent_events (audit_seq, intent_id, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)"
    ).run(seq, id, state.from, state.to, state.reason)
  }
  return seq
}

/** Bind successful records to their append-only audit row before returning or undoing them. */
export function recorded(
  db: DatabaseSync,
  id: string,
  direction: Direction
): { value: UpstreamResult; inverse: unknown } | undefined {
  const sql =
    direction === "execute"
      ? `SELECT e.*, a.detail_hash, a.action, a.target FROM executions e JOIN audit_log a ON a.seq=e.audit_seq WHERE e.intent_id=?`
      : `SELECT u.*, e.inverse_op, a.detail_hash, a.action, a.target FROM execution_undos u JOIN executions e ON e.intent_id=u.intent_id JOIN audit_log a ON a.seq=u.audit_seq WHERE u.intent_id=?`
  const row = db.prepare(sql).get(id)
  if (row === undefined) return undefined
  const result = parse(String(row["result"]))
  const inverse =
    row["inverse_op"] === null ? null : parse(String(row["inverse_op"]))
  const upstreamRef =
    row["upstream_ref"] === null ? null : String(row["upstream_ref"])
  if (
    row["action"] !== direction ||
    row["target"] !== id ||
    row["detail_hash"] !==
      payloadHash({ upstream_ref: upstreamRef, result, inverse })
  )
    throw new Error("record_mismatch")
  return { value: { upstreamRef, result }, inverse }
}

/** Whether a passkey that is still enrolled signed an approval of exactly this payload. */
export function hasSignedApproval(
  db: DatabaseSync,
  id: string,
  hash: string
): boolean {
  const approval = db
    .prepare(
      `SELECT a.bundle_hash FROM approvals a
       JOIN approval_nonces n ON n.nonce=a.nonce AND n.intent_id=a.intent_id
       JOIN credentials c ON c.credential_id=a.credential_id
       WHERE a.intent_id=? AND a.decision='approved' AND n.used_at IS NOT NULL AND c.revoked_at IS NULL`
    )
    .get(id)
  return approval?.["bundle_hash"] === hash
}

/** The one enabled, pinned write operation an intent runs as, and its connector's health. */
export function pinnedWrite(
  db: DatabaseSync,
  intent: Intent
): { connector: string; operation: string; open: boolean } | undefined {
  const bindings = intentBindings(db, intent.kind).filter(
    (binding) =>
      !("connector" in intent) || binding.connector === intent.connector
  )
  const binding = bindings.length === 1 ? bindings[0] : undefined
  if (
    binding === undefined ||
    pinnedOperation(db, binding.connector, binding.operation)?.effect !==
      "write"
  )
    return undefined
  const health = db
    .prepare("SELECT health FROM connectors WHERE name=?")
    .get(binding.connector)?.["health"]
  return { ...binding, open: health === "open" }
}
