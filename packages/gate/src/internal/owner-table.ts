import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction, ValidationResult } from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { ControlStateError, withControlView } from "./control-checkpoint"
import {
  approvedControlValue,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type { ControlAuthorization } from "./control-approvals"

// One owner-signed settings value: a single row, replaced whole by a signed policy.set ceremony on
// its own target, and verified against that ceremony on every read (ADR 0005). Nothing outside a
// ceremony can change what `approved` returns.

/** A value the gate refuses to prepare or store. The message is safe to show the owner. */
export class OwnerTableInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OwnerTableInvalid"
  }
}

/** A stored value that no longer matches its signed approval, so it is not used. */
export class OwnerTableUnverified extends Error {
  constructor(target: string) {
    super(`the stored ${target} settings do not match their signed approval`)
    this.name = "OwnerTableUnverified"
  }
}

export type OwnerTable<T> = {
  /** Prepares the ceremony over exactly this value; it is the whole replacement. */
  prepare: (
    db: DatabaseSync,
    value: unknown
  ) => {
    id: string
    payloadHash: string
    nonce: string
    challenge: string
    value: T
  }
  /** Replaces the stored value only inside a verified, single-use approval of this exact value. */
  set: (
    db: DatabaseSync,
    value: unknown,
    authorization?: ControlAuthorization
  ) => T
  /** The approved value, or `empty` when none was ever signed. Throws when it does not verify. */
  approved: (db: DatabaseSync) => T
}

export function ownerTable<T>(options: {
  /** The ceremony's target, also the audit row's. */
  target: string
  /** A fixed table name from `control-db.ts`, never input. */
  table: `approved_${string}`
  /** The audit row's action. */
  action: GateAuditAction
  validate: (value: unknown) => ValidationResult<T>
  /** The rules the schema cannot say; returns what is wrong, or undefined. */
  problem?: (value: T) => string | undefined
  empty: T
}): OwnerTable<T> {
  const { target, table, action } = options
  const detail = (hash: string, approvalRefHash: string) =>
    payloadHash({ settingsHash: hash, approvalRefHash })

  function checked(value: unknown): T {
    const parsed = options.validate(value)
    if (!parsed.ok)
      throw new OwnerTableInvalid(
        `invalid ${target} settings: ${parsed.errors.slice(0, 3).join("; ")}`
      )
    const problem = options.problem?.(parsed.value)
    if (problem !== undefined)
      throw new OwnerTableInvalid(`invalid ${target} settings: ${problem}`)
    return parsed.value
  }

  return {
    prepare(db, value) {
      const parsed = checked(value)
      const prepared = prepareControlApproval(db, "policy.set", target, parsed)
      return {
        id: prepared.id,
        payloadHash: prepared.payloadHash,
        nonce: prepared.nonce,
        challenge: controlApprovalChallenge(prepared),
        value: parsed,
      }
    },

    set(db, value, authorization) {
      const parsed = checked(value)
      const hash = payloadHash(parsed)
      return withControlApproval(
        db,
        "policy.set",
        target,
        hash,
        authorization,
        (approvalRefHash, approvalId) => {
          db.prepare(
            `INSERT INTO ${table} (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id`
          ).run(canonicalize(parsed), hash, approvalId)
          const audit = append(db, {
            actor: "approver",
            action,
            target,
            detailHash: detail(hash, approvalRefHash),
          })
          return { result: parsed, auditSeq: audit.seq }
        }
      )
    },

    approved(db) {
      return withControlView(db, (view) => {
        const row = db
          .prepare(
            `SELECT payload_json, payload_hash, approval_id FROM ${table} WHERE singleton = 1`
          )
          .get()
        if (row === undefined) return options.empty
        const approvalId = String(row["approval_id"])
        try {
          if (view !== undefined && !view.approvalAnchored(approvalId))
            throw new OwnerTableUnverified(target)
          const value = checked(JSON.parse(String(row["payload_json"])))
          const hash = payloadHash(value)
          const latest = db
            .prepare(
              "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
            )
            .get(target)
          if (
            canonicalize(value) !== row["payload_json"] ||
            hash !== row["payload_hash"] ||
            latest?.["id"] !== approvalId ||
            !approvedControlValue(
              db,
              approvalId,
              "policy.set",
              target,
              hash,
              action,
              (approvalRefHash) => detail(hash, approvalRefHash)
            )
          )
            throw new OwnerTableUnverified(target)
          return value
        } catch (error) {
          if (error instanceof ControlStateError) throw error
          throw new OwnerTableUnverified(target)
        }
      })
    },
  }
}
