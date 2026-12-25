import type { DatabaseSync } from "node:sqlite"
import type { GateAuditAction, ValidationResult } from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import {
  ControlStateError,
  controlTransaction,
  withControlView,
} from "./control-checkpoint"
import {
  ControlApprovalStale,
  approvedControlValue,
  controlApprovalChallenge,
  endPreparedChanges,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type {
  ControlAuthorization,
  PreparedControlApproval,
} from "./control-approvals"
import { latestSignature, storedNarrowing, storeNarrowing } from "./narrowing"

// One owner-signed settings value: a single row, replaced whole by a signed policy.set ceremony on
// its own target, and verified against that ceremony on every read (ADR 0005). A setting that can
// say what "less" means may also be narrowed without a signature (ADR 0023). Nothing else can
// change what `approved` returns.

/** A value the gate refuses to prepare or store. The message is safe to show the owner. */
export class OwnerTableInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OwnerTableInvalid"
  }
}

/** A stored value that no longer matches its signed approval, so it is not used. */
export class OwnerTableUnverified extends Error {
  constructor(name: string) {
    super(`the stored ${name} do not match their signed approval`)
    this.name = "OwnerTableUnverified"
  }
}

/** A change that needs the passkey was asked for without one: it lets more through somewhere. */
export class OpensAccess extends Error {
  constructor(name: string) {
    super(`the new ${name} open something, so they need your passkey`)
    this.name = "OpensAccess"
  }
}

/** The value in force is no longer the one a change was made from. */
export class SettingStale extends Error {
  constructor(name: string) {
    super(`the ${name} changed since you opened them`)
    this.name = "SettingStale"
  }
}

/**
 * Runs a change that needs no signature, and leaves one row in the log when it would have opened
 * something: whoever holds the session tried to open access without the passkey.
 */
export function refusedOpening<T>(
  db: DatabaseSync,
  target: string,
  change: () => T
): T {
  try {
    return change()
  } catch (error) {
    if (error instanceof OpensAccess)
      append(db, {
        actor: "owner",
        action: "access.open_refused",
        target,
        detailHash: payloadHash({ target }),
      })
    throw error
  }
}

export type OwnerTable<T> = {
  /** Parses a value as `prepare` does; throws `OwnerTableInvalid`. */
  checked: (value: unknown) => T
  /**
   * Prepares the ceremony over exactly this value; it is the whole replacement. `replaces` is the
   * hash of the value the change was made from, and another one in force throws `SettingStale`. A
   * screen that shows only what changes has to send it. One that shows the whole new value does not.
   */
  prepare: (
    db: DatabaseSync,
    value: unknown,
    replaces?: string
  ) => PreparedControlApproval & { challenge: string; value: T }
  /** Replaces the stored value only inside a verified, single-use approval of this exact value. */
  set: (
    db: DatabaseSync,
    value: unknown,
    authorization?: ControlAuthorization
  ) => T
  /**
   * The value in force: what the owner signed, or what they closed since. `empty` when nothing was
   * ever signed or closed. Throws when it does not verify.
   */
  approved: (db: DatabaseSync) => T
  /**
   * Replaces the value in force with one that lets through less. Needs no signature. `replaces` is
   * as for `prepare`. It ends any change prepared before it.
   */
  narrow: (db: DatabaseSync, value: unknown, replaces?: string) => T
}

export type OwnerTableOptions<T> = {
  /** The ceremony's target, also the audit row's. */
  target: string
  /** A fixed table name from `control-db.ts`, never input. */
  table: `approved_${string}`
  /** The audit row's action. */
  action: GateAuditAction
  /** What messages call the value. */
  name?: string
  /** What the audit detail calls the value's hash: rows already written name it. */
  hashName?: string
  validate: (value: unknown) => ValidationResult<T>
  /** The rules the schema cannot say; returns what is wrong, or undefined. */
  problem?: (value: T) => string | undefined
  /**
   * Throws to refuse a value that was made for another state. Runs inside the signing transaction,
   * before the value is stored. It also says why an approval has ended: a closing ends the one that
   * was prepared before it.
   */
  current?: (db: DatabaseSync, value: T) => void
  /** Whether `after` lets through no more than `before`. Without it only a signature changes it. */
  narrower?: (before: T, after: T) => boolean
  empty: T
}

export function ownerTable<T>(options: OwnerTableOptions<T>): OwnerTable<T> {
  const { target, table, action } = options
  const name = options.name ?? `${target} settings`
  const detail = (hash: string, approvalRefHash: string) =>
    payloadHash({ [options.hashName ?? "settingsHash"]: hash, approvalRefHash })

  function checked(value: unknown): T {
    const parsed = options.validate(value)
    if (!parsed.ok)
      throw new OwnerTableInvalid(
        `invalid ${name}: ${parsed.errors.slice(0, 3).join("; ")}`
      )
    const problem = options.problem?.(parsed.value)
    if (problem !== undefined)
      throw new OwnerTableInvalid(`invalid ${name}: ${problem}`)
    return parsed.value
  }

  function signed(
    db: DatabaseSync,
    anchored: (approvalId: string) => boolean
  ): T {
    const row = db
      .prepare(
        `SELECT payload_json, payload_hash, approval_id FROM ${table} WHERE singleton = 1`
      )
      .get()
    const latest = latestSignature(db, target)?.id
    // A deleted row is not a setting that was never signed: `empty` may allow more.
    if (row === undefined && latest === undefined) return options.empty
    const approvalId = String(row?.["approval_id"])
    if (row === undefined || latest !== approvalId || !anchored(approvalId))
      throw new OwnerTableUnverified(name)
    const value = checked(JSON.parse(String(row["payload_json"])))
    const hash = payloadHash(value)
    if (
      canonicalize(value) !== row["payload_json"] ||
      hash !== row["payload_hash"] ||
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
      throw new OwnerTableUnverified(name)
    return value
  }

  function approved(db: DatabaseSync): T {
    return withControlView(db, (view) => {
      try {
        const value = signed(
          db,
          (id) => view === undefined || view.approvalAnchored(id)
        )
        const { narrower } = options
        const stored =
          narrower === undefined ? undefined : storedNarrowing(db, target)
        if (narrower === undefined || stored === undefined) return value
        const left = checked(stored)
        if (!narrower(value, left)) throw new OwnerTableUnverified(name)
        return left
      } catch (error) {
        if (error instanceof ControlStateError) throw error
        throw new OwnerTableUnverified(name)
      }
    })
  }

  function checkReplaces(inForce: T, replaces: string): void {
    if (replaces !== payloadHash(inForce ?? null)) throw new SettingStale(name)
  }

  /** Nothing is in force under a value that does not verify, and signing a new one is the way out. */
  function inForce(db: DatabaseSync): T {
    try {
      return approved(db)
    } catch (error) {
      if (error instanceof OwnerTableUnverified) return options.empty
      throw error
    }
  }

  return {
    checked,

    prepare(db, value, replaces) {
      const parsed = checked(value)
      if (replaces !== undefined) checkReplaces(inForce(db), replaces)
      const prepared = prepareControlApproval(db, "policy.set", target, parsed)
      return {
        ...prepared,
        challenge: controlApprovalChallenge(prepared),
        value: parsed,
      }
    },

    set(db, value, authorization) {
      const parsed = checked(value)
      const hash = payloadHash(parsed)
      try {
        return withControlApproval(
          db,
          "policy.set",
          target,
          hash,
          authorization,
          (approvalRefHash, approvalId) => {
            options.current?.(db, parsed)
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
      } catch (error) {
        if (error instanceof ControlApprovalStale) options.current?.(db, parsed)
        throw error
      }
    },

    approved,

    narrow(db, value, replaces) {
      const parsed = checked(value)
      const before = approved(db)
      // Asked again after an answer that got lost: it is so already.
      if (canonicalize(before ?? null) === canonicalize(parsed)) {
        endPreparedChanges(db, "policy.set", target)
        return parsed
      }
      if (replaces !== undefined) checkReplaces(before, replaces)
      return refusedOpening(db, target, () =>
        controlTransaction(db, "narrowing", () => {
          if (options.narrower?.(approved(db), parsed) !== true)
            throw new OpensAccess(name)
          storeNarrowing(db, target, parsed)
          endPreparedChanges(db, "policy.set", target)
          return parsed
        })
      )
    },
  }
}
