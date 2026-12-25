import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction } from "@eido/schemas"
import { removeApnsTokensOfDevice } from "./apns-tokens"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { controlTransaction } from "./control-checkpoint"
import {
  controlApprovalChallenge,
  ControlApprovalStale,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type {
  ControlAuthorization,
  PreparedControlApproval,
} from "./control-approvals"
import { endUnusedCodes } from "./enrolment"
import { sha256 } from "./webauthn"

// Revoking a passkey or device key from the phone listener (#1229). A session alone cannot
// revoke: the owner signs a `policy.set` ceremony whose payload names the fingerprint, with any
// unrevoked key, and the gate verifies it at the mutation (ADR 0005). The phone listener never
// revokes the last key the owner signs in with: a stolen phone that also holds a passkey could
// otherwise lock the owner out, so that revoke stays on the Mac's control socket. Recovery
// (issue 682) is untouched. Every outcome, accepted or refused, is audited with hashes only.

export const PASSKEY_REVOKE_TARGET = "credential"

export type RevokeRefusal =
  | "unknown_credential"
  | "already_revoked"
  | "last_passkey"
  | "verification_failed"

export type PreparedPasskeyRevoke = PreparedControlApproval & {
  challenge: string
}

export type PrepareRevokeResult =
  | { ok: true; prepared: PreparedPasskeyRevoke }
  | { ok: false; code: Exclude<RevokeRefusal, "verification_failed"> }

export type SignedRevokeResult =
  | { ok: true; credentialId: string }
  | { ok: false; code: RevokeRefusal }
  | { ok: false; code: "stale"; message: string }

const hex = (value: string) => sha256(value).toString("hex")

function revokePayload(fingerprint: string) {
  return { action: "passkey.revoke", fingerprint }
}

function audit(
  db: DatabaseSync,
  action: GateAuditAction,
  subject: string,
  outcome: string
): number {
  return append(db, {
    actor: "approver",
    action,
    target: "credential",
    detailHash: payloadHash({ outcome, credential_sha256: hex(subject) }),
  }).seq
}

/** Why this fingerprint cannot be revoked over the phone listener, or its credential id. */
function check(
  db: DatabaseSync,
  fingerprint: string
):
  | { ok: true; credentialId: string }
  | { ok: false; code: Exclude<RevokeRefusal, "verification_failed"> } {
  const rows = db
    .prepare("SELECT credential_id, revoked_at, kind FROM credentials")
    .all()
  const target = rows.find(
    (row) => hex(String(row["credential_id"])) === fingerprint
  )
  if (target === undefined) return { ok: false, code: "unknown_credential" }
  if (target["revoked_at"] !== null)
    return { ok: false, code: "already_revoked" }
  const others = rows.filter(
    (row) => row !== target && row["revoked_at"] === null
  )
  // A passkey is the only way into the web app, so the last one stays; a device key may go
  // while any other key remains.
  const lockout =
    target["kind"] === "device"
      ? others.length === 0
      : !others.some((row) => row["kind"] !== "device")
  if (lockout) return { ok: false, code: "last_passkey" }
  return { ok: true, credentialId: String(target["credential_id"]) }
}

/**
 * Prepares the signed ceremony for revoking the key with this fingerprint, or refuses (audited)
 * when it is unknown, already revoked, or the last passkey.
 */
export function preparePasskeyRevoke(
  db: DatabaseSync,
  fingerprint: string
): PrepareRevokeResult {
  const checked = check(db, fingerprint)
  if (!checked.ok) {
    audit(db, "credential.revoke_refused", fingerprint, checked.code)
    return checked
  }
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    PASSKEY_REVOKE_TARGET,
    revokePayload(fingerprint)
  )
  return {
    ok: true,
    prepared: { ...prepared, challenge: controlApprovalChallenge(prepared) },
  }
}

class Refused extends Error {
  readonly code: Exclude<RevokeRefusal, "verification_failed">
  constructor(code: Exclude<RevokeRefusal, "verification_failed">) {
    super(code)
    this.code = code
  }
}

/**
 * Revokes the key with this fingerprint under the owner's signed assertion over the prepared
 * ceremony. The checks run again inside the transaction, so a key revoked or a passkey removed
 * since the prepare is refused. A refusal rolls everything back and is then audited.
 */
export function revokeSignedPasskey(
  db: DatabaseSync,
  fingerprint: string,
  authorization: ControlAuthorization
): SignedRevokeResult {
  try {
    // The roster changes, so the outer change is a roster change; the signed approval it
    // consumes is referenced by no pinned value, so the checkpoint accepts it as one.
    const credentialId = controlTransaction(db, "roster", () =>
      withControlApproval(
        db,
        "policy.set",
        PASSKEY_REVOKE_TARGET,
        payloadHash(revokePayload(fingerprint)),
        authorization,
        () => {
          const checked = check(db, fingerprint)
          if (!checked.ok) throw new Refused(checked.code)
          db.prepare(
            "UPDATE credentials SET revoked_at = ? WHERE credential_id = ?"
          ).run(new Date().toISOString(), checked.credentialId)
          endUnusedCodes(db, new Date())
          const auditSeq = audit(
            db,
            "credential.revoked",
            checked.credentialId,
            "revoked"
          )
          removeApnsTokensOfDevice(db, checked.credentialId)
          return { result: checked.credentialId, auditSeq }
        }
      )
    )
    return { ok: true, credentialId }
  } catch (error) {
    if (error instanceof ControlApprovalStale) {
      audit(db, "credential.revoke_refused", fingerprint, "stale")
      return { ok: false, code: "stale", message: error.reply }
    }
    const code = error instanceof Refused ? error.code : "verification_failed"
    audit(db, "credential.revoke_refused", fingerprint, code)
    return { ok: false, code }
  }
}
