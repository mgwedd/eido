import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction } from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { atomically } from "./transaction"

/** One live APNs device token of an enrolled device (#1176). */
export type ApnsToken = { id: string; credentialId: string; token: string }

/** Why a token stopped being sent to; the audit entry's detail records it, never the token. */
export type ApnsRemoval =
  | "apns_gone"
  | "bad_device_token"
  | "device_revoked"
  | "replaced"
  | "unregistered"

function auditToken(
  db: DatabaseSync,
  actor: "approver" | "system",
  action: GateAuditAction,
  id: string,
  detail: Record<string, string>
): void {
  append(db, {
    actor,
    action,
    target: id,
    detailHash: payloadHash({ tokenId: id, ...detail }),
  })
}

/** Marks one token revoked and audits it; a token already revoked changes nothing. True when it was live. */
function revoke(
  db: DatabaseSync,
  id: string,
  reason: ApnsRemoval,
  actor: "approver" | "system" = "system"
): boolean {
  const changed = db
    .prepare(
      "UPDATE apns_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    )
    .run(new Date().toISOString(), id)
  if (!Number(changed.changes)) return false
  auditToken(db, actor, "push.apns_removed", id, { reason })
  return true
}

/**
 * Stores `token` as the live APNs token of the device behind `credentialId`, replacing the one it
 * had (a device has one live token; iOS hands out a new one after a restore or reinstall). The
 * same token registered again is kept, not duplicated. Returns the token's id. The caller has
 * already checked that the credential is a live device credential.
 */
export function registerApnsToken(
  db: DatabaseSync,
  credentialId: string,
  token: string
): string {
  return atomically(db, () => {
    const live = db
      .prepare(
        "SELECT id, token FROM apns_tokens WHERE credential_id = ? AND revoked_at IS NULL"
      )
      .get(credentialId)
    if (live !== undefined) {
      if (live["token"] === token) return String(live["id"])
      revoke(db, String(live["id"]), "replaced")
    }
    const id = randomUUID()
    db.prepare(
      "INSERT INTO apns_tokens (id, credential_id, token, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
    ).run(id, credentialId, token, new Date().toISOString())
    auditToken(db, "approver", "push.apns_registered", id, {})
    return id
  })
}

/**
 * The live tokens: not revoked, and on a device whose credential is not revoked either, so a
 * revoked device is never sent to even before its tokens are marked.
 */
export function apnsTokens(db: DatabaseSync): ApnsToken[] {
  return db
    .prepare(
      `SELECT t.id, t.credential_id, t.token FROM apns_tokens t
       JOIN credentials c ON c.credential_id = t.credential_id
       WHERE t.revoked_at IS NULL AND c.revoked_at IS NULL
       ORDER BY t.created_at, t.id`
    )
    .all()
    .map((row) => ({
      id: String(row["id"]),
      credentialId: String(row["credential_id"]),
      token: String(row["token"]),
    }))
}

/** Stops sending to one token, with the audited `system` removal. */
export function removeApnsToken(
  db: DatabaseSync,
  id: string,
  reason: Exclude<ApnsRemoval, "device_revoked" | "replaced" | "unregistered">
): void {
  revoke(db, id, reason)
}

/** Removes every live token of a revoked device, each audited; call inside the revoke's transaction. */
export function removeApnsTokensOfDevice(
  db: DatabaseSync,
  credentialId: string
): void {
  const rows = db
    .prepare(
      "SELECT id FROM apns_tokens WHERE credential_id = ? AND revoked_at IS NULL"
    )
    .all(credentialId)
  for (const row of rows) revoke(db, String(row["id"]), "device_revoked")
}

/**
 * The device behind `credentialId` asks to stop being sent to (#1199): every live token of that
 * device, and only of that device, is revoked, each audited `push.apns_removed` with reason
 * `unregistered` and the approver as actor. Calling it again removes nothing. Returns how many
 * tokens it removed.
 */
export function unregisterApnsTokens(
  db: DatabaseSync,
  credentialId: string
): number {
  return atomically(db, () => {
    const rows = db
      .prepare(
        "SELECT id FROM apns_tokens WHERE credential_id = ? AND revoked_at IS NULL"
      )
      .all(credentialId)
    return rows.filter((row) =>
      revoke(db, String(row["id"]), "unregistered", "approver")
    ).length
  })
}

/** True when `credentialId` is an unrevoked credential of kind `device`, the native app's key. */
export function isLiveDevice(db: DatabaseSync, credentialId: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM credentials WHERE credential_id = ? AND kind = 'device' AND revoked_at IS NULL"
      )
      .get(credentialId) !== undefined
  )
}
