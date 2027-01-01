import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { GateControlDenyReason } from "@eido/schemas"
import { append, auditRowHash } from "./audit"
import { payloadHash } from "./canonical"
import {
  approvalRefHash,
  controlChallenge,
  hexDigest,
} from "./control-ceremony"
import { secureDatabase } from "./data-perms"
import { atomically } from "./transaction"
import {
  assertionType,
  fromBase64url,
  parseAuthenticatorData,
  parseClientData,
  verifyAssertionSignature,
} from "./webauthn"

// The protected control-state checkpoint (ADR 0005, #200).
//
// `eido-control.db` holds the connector pins, the approved policy and the credential roster, and
// a process that can write the file and its WAL can rewrite all of them together with a matching
// audit row. The gate therefore keeps one record outside the database, in a store only the gate
// can reach (the macOS Keychain on the Mac): a generation, the SHA-256 of a canonical snapshot of
// that control state, the credential roster, and the complete WebAuthn assertion of every active
// signed change. Before any read that can use connector or policy authority, the gate recomputes
// the snapshot from the database and compares it with the record; a difference denies the read.
//
// The record is loaded from the store at startup and before every control mutation, and the gate
// compares each read against its in-process copy of it, which only a successful publish changes.
// A mutation holds the write lock, checks the current state, makes the change, freezes the new
// snapshot, commits, and then publishes exactly that snapshot. A crash or a failed publish in
// between leaves the database ahead of the record, which denies authority until supervised
// recovery (`establishControlEpoch`). The gate never derives a record from the database on its
// own, except for a store that has never been initialised against a database with no control
// state at all.

export type ControlStore = {
  /**
   * The stored record, or undefined when the store was never initialised. Throws when unreadable,
   * and throws `ControlStoreLockedError` only when the store reports itself locked.
   */
  load: () => string | undefined
  /** Replaces the stored record. Throws when the write cannot be confirmed. */
  save: (value: string) => void
}

/** A store that cannot be read because its keychain is locked; it may become readable later. */
export class ControlStoreLockedError extends Error {
  constructor() {
    super("control checkpoint store is locked")
    this.name = "ControlStoreLockedError"
  }
}

/** In-memory store for tests and for tools that provide their own protection. */
export class MemoryControlStore implements ControlStore {
  value: string | undefined
  failSaves = false
  failLoads = false
  /** Loads fail as a locked keychain would. */
  locked = false

  load(): string | undefined {
    if (this.locked) throw new ControlStoreLockedError()
    if (this.failLoads) throw new Error("store unreadable")
    return this.value
  }

  save(value: string): void {
    if (this.failSaves) throw new Error("store write failed")
    this.value = value
  }
}

export type DenyReason = GateControlDenyReason

/** Authority-bearing reads and control changes throw this while the control state is unverified. */
export class ControlStateError extends Error {
  readonly reason: DenyReason
  constructor(reason: DenyReason) {
    super(`control state not verified: ${reason}`)
    this.name = "ControlStateError"
    this.reason = reason
  }
}

export type Assertion = {
  authenticatorData: string
  clientDataJSON: string
  signature: string
}

/** One signed control change with everything needed to verify its signature again after a restart. */
export type Provenance = {
  approvalId: string
  purpose: string
  target: string
  payloadHash: string
  nonce: string
  approvalRefHash: string
  credentialId: string
  signCount: number
  auditSeq: number
  auditRowHash: string
  assertion: Assertion
}

export type RosterEntry = {
  credentialId: string
  publicKey: string
  revoked: boolean
  /**
   * Present only on a device key (ADR 0016); a passkey entry has no kind, so records written
   * before device keys existed keep their hashes.
   */
  kind?: "device"
}

type ValueKind =
  | "policy"
  | "sensitivity"
  | "file-roots"
  | "inference-routes"
  | "messages-conversations"
  | "settings-tools"
  | "assistant-access"
  | "proton-pass"
  | "proton-drive"
  | "access-rules"
const VALUE_TABLES: readonly (readonly [ValueKind, string])[] = [
  ["policy", "approved_policy"],
  ["sensitivity", "approved_sensitivity"],
  ["file-roots", "approved_file_roots"],
  ["inference-routes", "approved_inference_routes"],
  ["messages-conversations", "approved_messages_conversations"],
  ["settings-tools", "approved_settings_tools"],
  ["assistant-access", "approved_assistant_access"],
  ["proton-pass", "approved_proton_pass"],
  ["proton-drive", "approved_proton_drive"],
  ["access-rules", "approved_access_rules"],
]

// Audit actions that move control state. The newest one's sequence and row hash are bound into
// the snapshot, so rolling the database back across any of them changes it.
const CONTROL_ACTIONS = [
  "connector.pinned",
  "policy.changed",
  "policy.sensitivity.changed",
  "files.roots.changed",
  "inference.routes.changed",
  "messages.conversations.changed",
  "settings.tools.changed",
  "assistant.access.changed",
  "pass.settings.changed",
  "drive.folders.changed",
  "access.rules.changed",
  "access.narrowed",
  "routines.changed",
  "credential.registered",
  "credential.revoked",
  "connector.disabled_unanchored",
  "control.epoch_established",
] as const

const newestControlRow = (log: string) =>
  `SELECT seq FROM ${log} WHERE action IN (${CONTROL_ACTIONS.map(
    (action) => `'${action}'`
  ).join(", ")}) ORDER BY seq DESC LIMIT 1`

/**
 * The newest row of those. The actions are written out, not bound: only then can SQLite answer from
 * the index `audit_log_control` instead of reading the log back to that row.
 */
export const NEWEST_CONTROL_ROW = newestControlRow("audit_log")

/** The same read from the log itself, so a file whose index was tampered with admits nothing. */
const NEWEST_CONTROL_ROW_IN_LOG = newestControlRow("audit_log NOT INDEXED")

type ApprovalBinding = {
  id: string
  purpose: string
  target: string
  payloadHash: string
  approvalRefHash: string | null
  auditSeq: number | null
  auditRowHash: string | null
}

/** The canonical control state. Health counters, sign counters and timestamps are excluded. */
export type Snapshot = {
  connectors: {
    name: string
    manifestHash: string
    pinApprovalRefHash: string | null
    pinApprovalId: string | null
  }[]
  values: { kind: ValueKind; payloadHash: string; approvalId: string }[]
  roster: RosterEntry[]
  approvals: ApprovalBinding[]
  head: { seq: number; rowHash: string } | null
  /** Present only when a setting was narrowed, so earlier records keep their hashes. */
  narrowed?: NarrowedBinding[]
}

/** What the owner closed on one target without signing (ADR 0023), bound to its audit row. */
type NarrowedBinding = {
  target: string
  payloadHash: string
  baseApprovalId: string | null
  auditSeq: number
  auditRowHash: string | null
}

/** The narrowing the gate stored in this transaction. */
export type Narrowing = Omit<NarrowedBinding, "auditRowHash">

/**
 * A first pin the gate made itself on enable, with no signature (#1218): the connector had no row
 * and its reviewed manifest was valid and of the same name. Only the gate's own auto-pin change
 * writes one, and only for the one connector row that change added, so a row planted in the
 * database never matches one.
 */
export type AutoPin = {
  target: string
  manifestHash: string
  approvalRefHash: string
}

export type ControlRecord = {
  version: 1
  installationId: string
  epoch: string
  generation: number
  snapshotHash: string
  roster: RosterEntry[]
  provenance: Provenance[]
  /** Present only when non-empty, so records written before auto-pins keep their bytes. */
  autoPins?: AutoPin[]
}

const MAX_RECORD_BYTES = 256 * 1024

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function bindingFor(db: DatabaseSync, id: string): ApprovalBinding | undefined {
  const row = db
    .prepare(
      "SELECT id, purpose, target, payload_hash, approval_ref_hash, audit_seq FROM control_approvals WHERE id = ?"
    )
    .get(id)
  if (row === undefined) return undefined
  const seq = typeof row["audit_seq"] === "number" ? row["audit_seq"] : null
  return {
    id: String(row["id"]),
    purpose: String(row["purpose"]),
    target: String(row["target"]),
    payloadHash: String(row["payload_hash"]),
    approvalRefHash: nullableString(row["approval_ref_hash"]),
    auditSeq: seq,
    auditRowHash: seq === null ? null : (auditRowHash(db, seq) ?? null),
  }
}

/** Recomputes the canonical control snapshot from the database. */
export function computeSnapshot(
  db: DatabaseSync,
  newestRow = NEWEST_CONTROL_ROW
): Snapshot {
  const approvalIds = new Set<string>()
  const connectors = db
    .prepare(
      "SELECT name, manifest_hash, pin_approval_ref_hash FROM connectors ORDER BY name"
    )
    .all()
    .map((row) => {
      const ref = nullableString(row["pin_approval_ref_hash"])
      const approval =
        ref === null
          ? undefined
          : db
              .prepare(
                "SELECT id FROM control_approvals WHERE approval_ref_hash = ?"
              )
              .get(ref)
      const id = nullableString(approval?.["id"])
      if (id !== null) approvalIds.add(id)
      return {
        name: String(row["name"]),
        manifestHash: String(row["manifest_hash"]),
        pinApprovalRefHash: ref,
        pinApprovalId: id,
      }
    })
  const values: Snapshot["values"] = []
  for (const [kind, table] of VALUE_TABLES) {
    const row = db
      .prepare(
        `SELECT payload_hash, approval_id FROM ${table} WHERE singleton = 1`
      )
      .get()
    if (row === undefined) continue
    const approvalId = String(row["approval_id"])
    approvalIds.add(approvalId)
    values.push({ kind, payloadHash: String(row["payload_hash"]), approvalId })
  }
  const roster = db
    .prepare(
      "SELECT credential_id, public_key, revoked_at, kind FROM credentials ORDER BY credential_id"
    )
    .all()
    .map((row): RosterEntry => ({
      credentialId: String(row["credential_id"]),
      publicKey: String(row["public_key"]),
      revoked: row["revoked_at"] !== null,
      ...(row["kind"] === "device" ? { kind: "device" } : {}),
    }))
  const approvals = [...approvalIds]
    .sort()
    .flatMap((id) => bindingFor(db, id) ?? [])
  const last = db.prepare(newestRow).get()
  const headSeq = typeof last?.["seq"] === "number" ? last["seq"] : undefined
  const headHash = headSeq === undefined ? undefined : auditRowHash(db, headSeq)
  const narrowed = db
    .prepare(
      "SELECT target, payload_hash, base_approval_id, audit_seq FROM control_narrowed ORDER BY target"
    )
    .all()
    .map((row): NarrowedBinding => {
      const auditSeq = Number(row["audit_seq"])
      return {
        target: String(row["target"]),
        payloadHash: String(row["payload_hash"]),
        baseApprovalId: nullableString(row["base_approval_id"]),
        auditSeq,
        auditRowHash: auditRowHash(db, auditSeq) ?? null,
      }
    })
  return {
    connectors,
    values,
    roster,
    approvals,
    head:
      headSeq === undefined || headHash === undefined
        ? null
        : { seq: headSeq, rowHash: headHash },
    ...(narrowed.length > 0 ? { narrowed } : {}),
  }
}

function snapshotHash(snapshot: Snapshot): string {
  return payloadHash(snapshot)
}

function hasControlState(snapshot: Snapshot): boolean {
  return (
    snapshot.connectors.length > 0 ||
    snapshot.values.length > 0 ||
    snapshot.roster.length > 0 ||
    snapshot.narrowed !== undefined ||
    snapshot.head !== null
  )
}

// ---- Record encoding. Input from the store is parsed, never cast.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseRoster(value: unknown): RosterEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: RosterEntry[] = []
  for (const entry of value as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry["credentialId"] !== "string" ||
      typeof entry["publicKey"] !== "string" ||
      typeof entry["revoked"] !== "boolean" ||
      (entry["kind"] !== undefined && entry["kind"] !== "device")
    )
      return undefined
    out.push({
      credentialId: entry["credentialId"],
      publicKey: entry["publicKey"],
      revoked: entry["revoked"],
      ...(entry["kind"] === "device" ? { kind: "device" } : {}),
    })
  }
  return out
}

function parseProvenance(value: unknown): Provenance[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: Provenance[] = []
  for (const entry of value as unknown[]) {
    if (!isRecord(entry)) return undefined
    const assertion = entry["assertion"]
    if (
      typeof entry["approvalId"] !== "string" ||
      typeof entry["purpose"] !== "string" ||
      typeof entry["target"] !== "string" ||
      typeof entry["payloadHash"] !== "string" ||
      typeof entry["nonce"] !== "string" ||
      typeof entry["approvalRefHash"] !== "string" ||
      typeof entry["credentialId"] !== "string" ||
      typeof entry["signCount"] !== "number" ||
      typeof entry["auditSeq"] !== "number" ||
      typeof entry["auditRowHash"] !== "string" ||
      !isRecord(assertion) ||
      typeof assertion["authenticatorData"] !== "string" ||
      typeof assertion["clientDataJSON"] !== "string" ||
      typeof assertion["signature"] !== "string"
    )
      return undefined
    out.push({
      approvalId: entry["approvalId"],
      purpose: entry["purpose"],
      target: entry["target"],
      payloadHash: entry["payloadHash"],
      nonce: entry["nonce"],
      approvalRefHash: entry["approvalRefHash"],
      credentialId: entry["credentialId"],
      signCount: entry["signCount"],
      auditSeq: entry["auditSeq"],
      auditRowHash: entry["auditRowHash"],
      assertion: {
        authenticatorData: assertion["authenticatorData"],
        clientDataJSON: assertion["clientDataJSON"],
        signature: assertion["signature"],
      },
    })
  }
  return out
}

const HASH = /^[0-9a-f]{64}$/

function parseAutoPins(value: unknown): AutoPin[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const out: AutoPin[] = []
  for (const entry of value as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry["target"] !== "string" ||
      typeof entry["manifestHash"] !== "string" ||
      !HASH.test(entry["manifestHash"]) ||
      typeof entry["approvalRefHash"] !== "string" ||
      !HASH.test(entry["approvalRefHash"])
    )
      return undefined
    out.push({
      target: entry["target"],
      manifestHash: entry["manifestHash"],
      approvalRefHash: entry["approvalRefHash"],
    })
  }
  return out
}

/** The record in `raw`, or undefined when it is not a well-formed version 1 record. */
export function parseControlRecord(raw: string): ControlRecord | undefined {
  if (raw.length > MAX_RECORD_BYTES) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value) || value["version"] !== 1) return undefined
  const roster = parseRoster(value["roster"])
  const provenance = parseProvenance(value["provenance"])
  const autoPins = parseAutoPins(value["autoPins"])
  const generation = value["generation"]
  if (
    roster === undefined ||
    provenance === undefined ||
    autoPins === undefined ||
    typeof value["installationId"] !== "string" ||
    typeof value["epoch"] !== "string" ||
    typeof generation !== "number" ||
    !Number.isInteger(generation) ||
    generation < 1 ||
    typeof value["snapshotHash"] !== "string" ||
    !/^[0-9a-f]{64}$/.test(value["snapshotHash"])
  )
    return undefined
  return {
    version: 1,
    installationId: value["installationId"],
    epoch: value["epoch"],
    generation,
    snapshotHash: value["snapshotHash"],
    roster,
    provenance,
    ...(autoPins.length > 0 ? { autoPins } : {}),
  }
}

function encode(record: ControlRecord): string {
  const raw = JSON.stringify(record)
  if (raw.length > MAX_RECORD_BYTES)
    throw new Error("control checkpoint record is too large")
  return raw
}

// ---- Provenance reverification: the stored assertion bytes prove the owner signed the change.

function reverify(record: ControlRecord): boolean {
  for (const p of record.provenance) {
    const key = record.roster.find((r) => r.credentialId === p.credentialId)
    const auth = fromBase64url(p.assertion.authenticatorData)
    const client = fromBase64url(p.assertion.clientDataJSON)
    const signature = fromBase64url(p.assertion.signature)
    if (
      key === undefined ||
      auth === undefined ||
      client === undefined ||
      signature === undefined
    )
      return false
    const parsedAuth = parseAuthenticatorData(auth)
    const parsedClient = parseClientData(client)
    if (
      parsedAuth === undefined ||
      parsedClient === undefined ||
      parsedAuth.signCount !== p.signCount ||
      parsedClient.type !== assertionType(key.kind) ||
      parsedClient.challenge !==
        controlChallenge(
          p.purpose,
          p.target,
          p.approvalId,
          p.payloadHash,
          p.nonce
        ) ||
      !verifyAssertionSignature(
        Buffer.from(key.publicKey, "base64url"),
        auth,
        client,
        signature
      ) ||
      approvalRefHash({
        id: p.approvalId,
        purpose: p.purpose,
        target: p.target,
        payloadHash: p.payloadHash,
        credentialHash: hexDigest(p.credentialId),
        signatureHash: hexDigest(p.assertion.signature),
        signCount: p.signCount,
        nonce: p.nonce,
      }) !== p.approvalRefHash
    )
      return false
  }
  return true
}

// ---- One gate process per control store.

type Lock = { release: () => void }

/** SQLITE_BUSY, whatever its extended code: another process has the lock. */
const isBusy = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 0xff) === 5

/**
 * A transaction that never ends holds a lock of the operating system on the file, so it is gone the
 * moment the gate is, however it ends. A process number written into the file is not: after a power
 * cut it can be another program's, and a full disk leaves the file empty. Nothing is ever written
 * here, and no journal file is made, so the lock needs no room either.
 */
function acquireLock(path: string): Lock | undefined {
  secureDatabase(path)
  const file = new DatabaseSync(path, { timeout: 0 })
  try {
    file.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE")
  } catch (error) {
    file.close()
    if (isBusy(error)) return undefined
    throw error
  }
  return {
    release: () => {
      if (file.isOpen) file.close()
    },
  }
}

/** Where a version from before wrote the process number of its gate, beside the lock file. */
const EARLIER_LOCK_FILE = "eido-control.lock"

/** A process of this number runs. 0 and what is no number name no process. */
function runs(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/**
 * Such a version, gone back to after an update, never looks at the lock above. A normal start does
 * not ask after it: its number can be another program's by then, and only recovery, which revokes
 * every passkey, has to be sure.
 */
function refuseBesideEarlierGate(lockPath: string): void {
  const path = join(dirname(lockPath), EARLIER_LOCK_FILE)
  let pid: number
  try {
    pid = Number(readFileSync(path, "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return
    throw error
  }
  if (runs(pid))
    throw new Error(
      `a gate from an earlier version is running against this control store (process ${String(pid)}): stop eido with pnpm stack:stop, then run this again. If nothing of eido runs, delete ${path}`
    )
}

// ---- Guard state, one per database.

type State = {
  store: ControlStore
  retry: Retry
  lock: Lock | undefined
  denied: DenyReason | undefined
  record: ControlRecord | undefined
  raw: string | undefined
  /**
   * The last record this gate held, kept through a denial. A store retry may only take
   * this record back, or a later one of the same installation and epoch.
   */
  held: Held | undefined
  depth: number
  pending: Provenance[]
  /** The auto-pin made in this transaction, if any (#1218). */
  pendingAutoPins: AutoPin[]
  /** The narrowing stored in this transaction, if any (ADR 0023). */
  pendingNarrowings: Narrowing[]
}

type Held = {
  installationId: string
  epoch: string
  generation: number
  raw: string
}

const guards = new WeakMap<DatabaseSync, State>()

export type ControlCheckpoint = {
  /** Undefined while authority reads are allowed, else why they are denied. */
  denied: () => DenyReason | undefined
  /** The protected generation, for status output. */
  generation: () => number | undefined
  /** Releases the instance lock and detaches the guard. */
  close: () => void
}

/** Runs `run` once after `delayMs` and returns a function that cancels it. */
export type RetrySchedule = (run: () => void, delayMs: number) => () => void

export type AttachOptions = {
  store: ControlStore
  /** The single-instance lock file; a second live gate on the same store is denied. */
  lockPath?: string
  /** Schedules the next checkpoint load while the denial is retryable. Defaults to an unref'd timer. */
  schedule?: RetrySchedule
  /** Told each time a retry or a control change moves the denial after attach. */
  onChange?: (denied: DenyReason | undefined) => void
}

/** Store retries: the first after 5 s, doubling, then every 5 min until the load succeeds. */
export const LOCKED_RETRY_FIRST_MS = 5_000
export const LOCKED_RETRY_MAX_MS = 300_000

/** The delay before retry number `attempt` (0 for the first). */
export function lockedRetryDelay(attempt: number): number {
  return Math.min(LOCKED_RETRY_FIRST_MS * 2 ** attempt, LOCKED_RETRY_MAX_MS)
}

type Retry = {
  schedule: RetrySchedule
  onChange: (denied: DenyReason | undefined) => void
  attempt: number
  cancel: (() => void) | undefined
  closed: boolean
}

const unrefTimer: RetrySchedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs)
  // A pending retry never keeps the process alive on its own.
  timer.unref()
  return () => clearTimeout(timer)
}

function deny(state: State, reason: DenyReason): void {
  state.denied = reason
  state.record = undefined
  state.raw = undefined
}

function anchor(state: State, record: ControlRecord, raw: string): void {
  state.denied = undefined
  state.record = record
  state.raw = raw
  state.held = {
    installationId: record.installationId,
    epoch: record.epoch,
    generation: record.generation,
    raw,
  }
}

/**
 * True when a reloaded record could not follow the one this gate held: another installation or
 * epoch, an older generation, or different content under the same generation. That is a rollback
 * (an older Keychain file with an older database) or a second writer, never a lock.
 */
function behindHeld(held: Held, record: ControlRecord, raw: string): boolean {
  return (
    record.installationId !== held.installationId ||
    record.epoch !== held.epoch ||
    record.generation < held.generation ||
    (record.generation === held.generation && raw !== held.raw)
  )
}

/**
 * Appends one audit row for a move into or out of `keychain_locked` (#878): the reason only, never
 * record contents. The denial is already decided and the file log records the same move, so a
 * failed append changes nothing and never stops the retry.
 */
function auditLockMove(db: DatabaseSync, denied: DenyReason | undefined): void {
  try {
    append(db, {
      actor: "system",
      action:
        denied === "keychain_locked"
          ? "control.keychain_locked"
          : "control.keychain_lock_cleared",
      target: "control",
      detailHash: payloadHash({ reason: denied ?? "verified" }),
    })
  } catch {
    // See above: the audit row is a record of the move, not a condition of it.
  }
}

/** A failing listener never changes the denial and never stops the retry. */
function notify(retry: Retry, denied: DenyReason | undefined): void {
  try {
    retry.onChange(denied)
  } catch {
    // The listener only logs; the checkpoint state is already decided.
  }
}

/**
 * Loads the stored record and verifies it against the database: the one check that admits
 * authority, at startup and on every retry. A store that reports itself locked
 * denies as `keychain_locked`; any other load failure is `store_unreadable`.
 */
function loadAndVerify(db: DatabaseSync, state: State): void {
  let raw: string | undefined
  try {
    raw = state.store.load()
  } catch (error) {
    deny(
      state,
      error instanceof ControlStoreLockedError
        ? "keychain_locked"
        : "store_unreadable"
    )
    return
  }
  const snapshot = computeSnapshot(db, NEWEST_CONTROL_ROW_IN_LOG)
  if (raw === undefined) {
    // An emptied store after this gate held a record is a rollback, not a new installation.
    if (state.held !== undefined) {
      deny(state, "stale_generation")
      return
    }
    if (hasControlState(snapshot)) {
      deny(state, "uninitialized")
      return
    }
    const record = initialRecord(snapshot)
    try {
      raw = encode(record)
      state.store.save(raw)
    } catch {
      deny(state, "checkpoint_write_failed")
      return
    }
    anchor(state, record, raw)
    return
  }
  const record = parseControlRecord(raw)
  if (record === undefined) {
    deny(state, "store_malformed")
  } else if (state.held !== undefined && behindHeld(state.held, record, raw)) {
    deny(state, "stale_generation")
  } else if (!reverify(record)) {
    deny(state, "reverify_failed")
  } else if (snapshotHash(snapshot) !== record.snapshotHash) {
    deny(state, "control_state_mismatch")
  } else {
    anchor(state, record, raw)
  }
}

/**
 * Whether a later load may clear this denial: a locked store always, and an unreadable one only
 * after this gate held a verified record, so the retried load must bring that record or a later
 * one back. A start that never verified, and every other reason, is left to the owner.
 */
function retryable(state: State): boolean {
  return (
    state.denied === "keychain_locked" ||
    (state.denied === "store_unreadable" && state.held !== undefined)
  )
}

/** While the denial is retryable, schedules the next load. */
function scheduleRetry(db: DatabaseSync, state: State): void {
  const retry = state.retry
  if (retry.closed || retry.cancel !== undefined) return
  if (!retryable(state)) return
  const delay = lockedRetryDelay(retry.attempt)
  retry.attempt++
  retry.cancel = retry.schedule(() => {
    retry.cancel = undefined
    const before = state.denied
    if (retry.closed || before === undefined || !retryable(state)) return
    try {
      loadAndVerify(db, state)
    } catch {
      // A database error mid-load proves nothing: stay denied and try again later.
      deny(state, before)
    }
    const after = state.denied
    if (after === undefined) retry.attempt = 0
    scheduleRetry(db, state)
    if (after !== before) {
      if (before === "keychain_locked" || after === "keychain_locked")
        auditLockMove(db, after)
      notify(retry, after)
    }
  }, delay)
}

function initialRecord(snapshot: Snapshot): ControlRecord {
  return {
    version: 1,
    installationId: randomUUID(),
    epoch: randomUUID(),
    generation: 1,
    snapshotHash: snapshotHash(snapshot),
    roster: [],
    provenance: [],
  }
}

/**
 * Attaches the checkpoint to this database. Startup fails closed: a missing, unreadable,
 * malformed, unverifiable or mismatched record denies every authority read until supervised
 * recovery. A store that reports itself locked denies as `keychain_locked` and is loaded again on
 * a back-off timer, with the same verification, until it verifies or fails another way; a store
 * that is unreadable after a record was held is retried the same way. A store
 * that was never initialised is initialised only when the database holds no control state at all;
 * otherwise it stays denied until `establishControlEpoch` runs.
 */
export function attachControlCheckpoint(
  db: DatabaseSync,
  options: AttachOptions
): ControlCheckpoint {
  const state: State = {
    store: options.store,
    retry: {
      schedule: options.schedule ?? unrefTimer,
      onChange: options.onChange ?? (() => undefined),
      attempt: 0,
      cancel: undefined,
      closed: false,
    },
    lock: undefined,
    denied: undefined,
    record: undefined,
    raw: undefined,
    held: undefined,
    depth: 0,
    pending: [],
    pendingAutoPins: [],
    pendingNarrowings: [],
  }
  guards.set(db, state)
  if (options.lockPath !== undefined) {
    state.lock = acquireLock(options.lockPath)
    if (state.lock === undefined) {
      state.denied = "second_instance"
      return handle(db, state)
    }
  }
  loadAndVerify(db, state)
  if (state.denied === "keychain_locked") auditLockMove(db, state.denied)
  scheduleRetry(db, state)
  return handle(db, state)
}

/**
 * Called when a vault read fails because the keychain is locked (#878). A gate whose checkpoint
 * verified moves into `keychain_locked`, as a locked load at a control change does: authority
 * reads are denied, the back-off retry starts and the listener is told. Any other denial is kept,
 * so a lock never turns a denial that needs recovery into one the retry can leave. Never throws.
 */
export function reportKeychainLocked(db: DatabaseSync): void {
  const state = guards.get(db)
  if (state === undefined || state.denied !== undefined) return
  deny(state, "keychain_locked")
  auditLockMove(db, state.denied)
  scheduleRetry(db, state)
  notify(state.retry, state.denied)
}

function handle(db: DatabaseSync, state: State): ControlCheckpoint {
  return {
    denied: () => state.denied,
    generation: () => state.record?.generation,
    close: () => {
      state.retry.closed = true
      state.retry.cancel?.()
      state.retry.cancel = undefined
      state.lock?.release()
      if (guards.get(db) === state) guards.delete(db)
    },
  }
}

/** What an authority read may rely on: which stored values carry an anchored owner signature. */
export type ControlView = {
  /** True when this connector's current pin was signed and its assertion is retained. */
  pinAnchored: (name: string, pinApprovalRefHash: string | null) => boolean
  /** True when this approved value's signed approval is retained. */
  approvalAnchored: (approvalId: string) => boolean
}

function verify(state: State, db: DatabaseSync): ControlRecord {
  if (state.denied !== undefined) throw new ControlStateError(state.denied)
  const record = state.record
  if (record === undefined) throw new ControlStateError("store_unreadable")
  if (snapshotHash(computeSnapshot(db)) !== record.snapshotHash)
    throw new ControlStateError("control_state_mismatch")
  return record
}

function viewOf(record: ControlRecord): ControlView {
  return {
    pinAnchored: (name, ref) =>
      ref !== null &&
      (record.provenance.some(
        (p) =>
          p.purpose === "manifest.pin" &&
          p.target === name &&
          p.approvalRefHash === ref
      ) ||
        (record.autoPins ?? []).some(
          (pin) => pin.target === name && pin.approvalRefHash === ref
        )),
    approvalAnchored: (id) =>
      record.provenance.some((p) => p.approvalId === id),
  }
}

/**
 * Runs `read` against the verified control state, in one read transaction so the rows it reads
 * are the rows that were verified. Throws `ControlStateError` when the state does not match the
 * protected record. With no checkpoint attached (tests, unprotected development) the view is
 * undefined and nothing is anchored or enforced.
 */
export function withControlView<T>(
  db: DatabaseSync,
  read: (view: ControlView | undefined) => T
): T {
  const state = guards.get(db)
  if (state === undefined) return read(undefined)
  const own = !db.isTransaction
  if (own) db.exec("BEGIN")
  try {
    return read(viewOf(verify(state, db)))
  } finally {
    if (own) db.exec("COMMIT")
  }
}

/** What a read of the control state stands on besides the database: the record held, or why none. */
export type ControlMark = { record?: unknown; denied?: DenyReason | undefined }

export function controlMark(db: DatabaseSync): ControlMark {
  const state = guards.get(db)
  return state === undefined
    ? {}
    : { record: state.record, denied: state.denied }
}

/** Throws `ControlStateError` unless the control state matches the protected record. */
export function requireControlState(db: DatabaseSync): void {
  withControlView(db, () => undefined)
}

/** Non-throwing status for administrative reads, which may report a mismatch but never serve it. */
export function controlStatus(
  db: DatabaseSync
): { enforced: false } | { enforced: true; denied: DenyReason | undefined } {
  const state = guards.get(db)
  if (state === undefined) return { enforced: false }
  try {
    verify(state, db)
    return { enforced: true, denied: undefined }
  } catch (error) {
    return {
      enforced: true,
      denied:
        error instanceof ControlStateError ? error.reason : "store_unreadable",
    }
  }
}

export type CapturedAssertion = {
  approvalId: string
  purpose: string
  target: string
  payloadHash: string
  nonce: string
  approvalRefHash: string
  credentialId: string
  signCount: number
  auditSeq: number
  assertion: Assertion
}

/** Records the verified assertion of a control change made in this transaction. */
export function captureControlAssertion(
  db: DatabaseSync,
  captured: CapturedAssertion
): void {
  const state = guards.get(db)
  if (state === undefined || state.depth === 0) return
  const rowHash = auditRowHash(db, captured.auditSeq)
  if (rowHash === undefined)
    throw new ControlStateError("unsigned_control_change")
  state.pending.push({ ...captured, auditRowHash: rowHash })
}

/** Records the auto-pin made in this transaction; only an `auto-pin` change accepts one. */
export function captureAutoPin(db: DatabaseSync, pin: AutoPin): void {
  const state = guards.get(db)
  if (state === undefined || state.depth === 0) return
  state.pendingAutoPins.push(pin)
}

/** Records the narrowing made in this transaction; only a `narrowing` change accepts one. */
export function captureNarrowing(db: DatabaseSync, narrowing: Narrowing): void {
  const state = guards.get(db)
  if (state === undefined || state.depth === 0) return
  state.pendingNarrowings.push(narrowing)
}

export type ControlChangeKind =
  /** A change the owner signed: its assertion must be captured in the same transaction. */
  | "signed"
  /** The credential roster changed through the gate's own authenticated enrolment or revocation. */
  | "roster"
  /**
   * The gate's unsigned first pin of a never-pinned connector on enable (#1218): exactly one new
   * connector row, matching the captured auto-pin, and nothing else.
   */
  | "auto-pin"
  /**
   * The owner took access away, or saved their routines, without signing (ADR 0023, ADR 0028):
   * exactly one target's narrowing row, matching the captured one, and nothing else.
   */
  | "narrowing"

function sameJson(a: unknown, b: unknown): boolean {
  return payloadHash(a) === payloadHash(b)
}

/** Whether `after` is `before` plus exactly the one connector row the auto-pin describes. */
function onlyAutoPinned(
  before: Snapshot,
  after: Snapshot,
  pin: AutoPin
): boolean {
  if (before.connectors.some((c) => c.name === pin.target)) return false
  const added = after.connectors.find((c) => c.name === pin.target)
  if (
    added === undefined ||
    added.manifestHash !== pin.manifestHash ||
    added.pinApprovalRefHash !== pin.approvalRefHash ||
    added.pinApprovalId !== null
  )
    return false
  return sameJson(
    before.connectors,
    after.connectors.filter((c) => c.name !== pin.target)
  )
}

/**
 * Whether the narrowing rows moved only as this kind of change allows: a `narrowing` stores the one
 * captured row, a signature may drop the row of the target it signed, and nothing else touches them.
 */
function narrowedAsAllowed(
  state: State,
  kind: ControlChangeKind,
  before: Snapshot,
  after: Snapshot
): boolean {
  const was = before.narrowed ?? []
  const is = after.narrowed ?? []
  const [stored, ...others] = state.pendingNarrowings
  if (kind === "narrowing") {
    const row = is.find(({ target }) => target === stored?.target)
    if (stored === undefined || others.length > 0 || row === undefined)
      return false
    const { auditRowHash: bound, ...rest } = row
    const except = (rows: readonly NarrowedBinding[]) =>
      rows.filter(({ target }) => target !== stored.target)
    return (
      bound !== null &&
      sameJson(rest, stored) &&
      sameJson(except(was), except(is))
    )
  }
  if (stored !== undefined) return false
  const signed = new Set(
    kind === "signed"
      ? state.pending
          .filter(({ purpose }) => purpose === "policy.set")
          .map(({ target }) => target)
      : []
  )
  return sameJson(
    was.filter(
      ({ target }) =>
        !signed.has(target) || is.some((row) => row.target === target)
    ),
    is
  )
}

function nextRecord(
  state: State,
  previous: ControlRecord,
  kind: ControlChangeKind,
  before: Snapshot,
  after: Snapshot
): ControlRecord {
  const referenced = new Set(after.approvals.map((a) => a.id))
  const kept = previous.provenance.filter((p) => referenced.has(p.approvalId))
  const added = state.pending.filter((p) => referenced.has(p.approvalId))
  // A newer signed change to the same value supersedes the older assertion.
  const provenance = [
    ...kept.filter(
      (p) =>
        !added.some((a) => a.purpose === p.purpose && a.target === p.target)
    ),
    ...added,
  ]
  const stateChanged =
    !sameJson(before.connectors, after.connectors) ||
    !sameJson(before.values, after.values) ||
    !sameJson(before.approvals, after.approvals)
  if (!narrowedAsAllowed(state, kind, before, after))
    throw new ControlStateError("unsigned_control_change")
  const autoPinned = state.pendingAutoPins
  // An auto-pin stays only while its connector still holds exactly that pin; a signed re-pin
  // replaces it.
  const autoPins = (previous.autoPins ?? []).filter((pin) =>
    after.connectors.some(
      (c) =>
        c.name === pin.target &&
        c.manifestHash === pin.manifestHash &&
        c.pinApprovalRefHash === pin.approvalRefHash
    )
  )
  if (kind === "auto-pin") {
    const pin = autoPinned[0]
    if (
      autoPinned.length !== 1 ||
      pin === undefined ||
      state.pending.length > 0 ||
      !sameJson(before.roster, after.roster) ||
      !sameJson(before.values, after.values) ||
      !sameJson(before.approvals, after.approvals) ||
      !onlyAutoPinned(before, after, pin)
    )
      throw new ControlStateError("unsigned_control_change")
    autoPins.push(pin)
  } else if (autoPinned.length > 0) {
    throw new ControlStateError("unsigned_control_change")
  } else if (kind === "narrowing" && !sameJson(before.roster, after.roster)) {
    throw new ControlStateError("unsigned_control_change")
  } else if (kind === "signed") {
    // Nothing about the roster moves through a signed change, and a change to a pin or a policy
    // value must arrive with its assertion.
    if (!sameJson(before.roster, after.roster))
      throw new ControlStateError("unsigned_control_change")
    if (stateChanged && added.length === 0)
      throw new ControlStateError("unsigned_control_change")
  } else if (stateChanged || added.length > 0) {
    throw new ControlStateError("unsigned_control_change")
  }
  return {
    version: 1,
    installationId: previous.installationId,
    epoch: previous.epoch,
    generation: previous.generation + 1,
    snapshotHash: snapshotHash(after),
    roster: after.roster,
    provenance,
    ...(autoPins.length > 0 ? { autoPins } : {}),
  }
}

/**
 * Runs a control change as one transaction under the checkpoint protocol: take the write lock,
 * check the stored record is still the one this gate holds and that the database matches it, make
 * the change, freeze the new snapshot, commit, publish exactly that snapshot, and check the
 * committed database against it. With no checkpoint attached it is a plain transaction.
 */
export function controlTransaction<T>(
  db: DatabaseSync,
  kind: ControlChangeKind,
  work: () => T
): T {
  const state = guards.get(db)
  if (state === undefined) return atomically(db, work)
  if (state.depth > 0) return atomically(db, work)
  if (db.isTransaction) throw new ControlStateError("unsupported_transaction")
  let next: ControlRecord | undefined
  let nextRaw = ""
  // Set when the store load fails; reported once the transaction has rolled back, so the audit
  // row of a lock is not rolled back with it.
  let failed: DenyReason | undefined
  state.depth = 1
  state.pending = []
  state.pendingAutoPins = []
  state.pendingNarrowings = []
  try {
    const result = atomically(db, () => {
      if (state.denied !== undefined) throw new ControlStateError(state.denied)
      let stored: string | undefined
      try {
        stored = state.store.load()
      } catch (error) {
        // A keychain locked after startup denies until a retried load verifies again.
        const reason =
          error instanceof ControlStoreLockedError
            ? "keychain_locked"
            : "store_unreadable"
        deny(state, reason)
        failed = reason
        throw new ControlStateError(reason)
      }
      // Another gate instance moved the protected record on: stop, never overwrite it.
      if (stored !== state.raw) throw new ControlStateError("stale_generation")
      const previous = verify(state, db)
      const before = computeSnapshot(db)
      const out = work()
      const after = computeSnapshot(db)
      next = nextRecord(state, previous, kind, before, after)
      nextRaw = encode(next)
      return out
    })
    if (next === undefined)
      throw new ControlStateError("unsigned_control_change")
    if (next.snapshotHash === state.record?.snapshotHash) return result
    try {
      state.store.save(nextRaw)
    } catch {
      // The database is ahead of the protected record: deny until supervised recovery.
      deny(state, "checkpoint_write_failed")
      throw new ControlStateError("checkpoint_write_failed")
    }
    anchor(state, next, nextRaw)
    if (snapshotHash(computeSnapshot(db)) !== next.snapshotHash) {
      deny(state, "control_state_mismatch")
      throw new ControlStateError("control_state_mismatch")
    }
    return result
  } finally {
    state.depth = 0
    state.pending = []
    state.pendingAutoPins = []
    state.pendingNarrowings = []
    if (failed !== undefined) {
      if (failed === "keychain_locked") auditLockMove(db, failed)
      scheduleRetry(db, state)
      notify(state.retry, failed)
    }
  }
}

// ---- Supervised recovery and migration, run by a local administrator with the gate stopped.

export type EpochResult = {
  installationId: string
  epoch: string
  generation: number
  revokedCredentials: number
  disabledConnectors: number
}

/**
 * Establishes a new installation epoch from the database as it is, for an installation that has
 * no usable checkpoint: an upgrade from before the anchor, a lost or damaged record, or a database
 * ahead of the record after a crash. It never trusts the old signed state: every enrolled passkey
 * is revoked, every connector is disabled, and no old pin or policy value counts as signed, so the
 * owner must enrol a passkey on the Mac again (`enrol-code`) and sign each pin and policy change
 * afresh. Old rows stay for review. Refused while a gate runs against the same store.
 */
export function establishControlEpoch(
  db: DatabaseSync,
  options: AttachOptions
): EpochResult {
  const lock =
    options.lockPath === undefined ? undefined : acquireLock(options.lockPath)
  if (options.lockPath !== undefined && lock === undefined)
    throw new Error("a gate is running against this control store")
  try {
    if (options.lockPath !== undefined)
      refuseBesideEarlierGate(options.lockPath)
    guards.delete(db)
    let previous: ControlRecord | undefined
    try {
      const raw = options.store.load()
      previous = raw === undefined ? undefined : parseControlRecord(raw)
    } catch {
      previous = undefined
    }
    const installationId = previous?.installationId ?? randomUUID()
    const epoch = randomUUID()
    const generation = (previous?.generation ?? 0) + 1
    let revoked = 0
    let disabled = 0
    const snapshot = atomically(db, () => {
      const now = new Date().toISOString()
      for (const row of db
        .prepare("SELECT name, manifest_hash FROM connectors WHERE enabled = 1")
        .all()) {
        append(db, {
          actor: "system",
          action: "connector.disabled_unanchored",
          target: String(row["name"]),
          detailHash: payloadHash({
            manifestHash: String(row["manifest_hash"]),
          }),
        })
        disabled++
      }
      db.exec("UPDATE connectors SET enabled = 0 WHERE enabled = 1")
      revoked = Number(
        db
          .prepare(
            "UPDATE credentials SET revoked_at = ? WHERE revoked_at IS NULL"
          )
          .run(now).changes
      )
      db.prepare(
        "UPDATE control_approvals SET superseded_at = ? WHERE used_at IS NULL AND superseded_at IS NULL"
      ).run(now)
      append(db, {
        actor: "system",
        action: "control.epoch_established",
        target: "control",
        detailHash: payloadHash({ installationId, epoch, generation }),
      })
      return computeSnapshot(db)
    })
    options.store.save(
      encode({
        version: 1,
        installationId,
        epoch,
        generation,
        snapshotHash: snapshotHash(snapshot),
        roster: snapshot.roster,
        provenance: [],
      })
    )
    return {
      installationId,
      epoch,
      generation,
      revokedCredentials: revoked,
      disabledConnectors: disabled,
    }
  } finally {
    lock?.release()
  }
}

export type CheckpointReport = {
  state: "uninitialized" | "ready" | "denied"
  reason?: DenyReason
  installationId?: string
  epoch?: string
  generation?: number
  signedChanges?: number
}

/** Read-only report for `status`: the record's identity and whether the database matches it. */
export function inspectControlCheckpoint(
  db: DatabaseSync,
  store: ControlStore
): CheckpointReport {
  let raw: string | undefined
  try {
    raw = store.load()
  } catch (error) {
    return {
      state: "denied",
      reason:
        error instanceof ControlStoreLockedError
          ? "keychain_locked"
          : "store_unreadable",
    }
  }
  if (raw === undefined) return { state: "uninitialized" }
  const record = parseControlRecord(raw)
  if (record === undefined)
    return { state: "denied", reason: "store_malformed" }
  const identity = {
    installationId: record.installationId,
    epoch: record.epoch,
    generation: record.generation,
    signedChanges: record.provenance.length,
  }
  if (!reverify(record))
    return { state: "denied", reason: "reverify_failed", ...identity }
  if (snapshotHash(computeSnapshot(db)) !== record.snapshotHash)
    return { state: "denied", reason: "control_state_mismatch", ...identity }
  return { state: "ready", ...identity }
}
