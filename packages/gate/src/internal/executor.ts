import type { DatabaseSync } from "node:sqlite"
import {
  isLapseReason,
  validateIntent,
  validateGateFileHelperRequest,
  validateGateFileRoots,
  validateThingsRestore,
} from "@eido/schemas"
import type {
  GateAuditAction,
  GateFileHelperRequest,
  GateFileHelperResponse,
  GateFileRoot,
  GateNotPutBack,
  Intent,
  ThingsRestore,
} from "@eido/schemas"
import { createHash, randomUUID } from "node:crypto"
import type { FileHelper } from "./files/file-helper"
import { approvedFileRoot } from "./files/file-roots"
import { createFile, moveFile, trashFile } from "./files/file-ops"
import { NothingSentError } from "./mail-send"
import { outcomeUnknown, sentNothing } from "./session-bridge/client"
import { append } from "./audit"
import { PROTON_CALENDAR_CONNECTOR, PROTON_CONNECTOR } from "./bridge/config"
import { canonicalize, payloadHash } from "./canonical"
import {
  getPinnedManifest,
  intentBindings,
  pinnedOperation,
} from "./connectors"
import { UNDOABLE_KINDS } from "./decisions/places"
import { ownerApproved, runProblem } from "./decisions/run"
import { answersConversation } from "./conversation"
import type { ConversationCheck } from "./conversation"
import {
  AGAIN_REASON,
  CLAIM_RELEASED,
  CLOSED_REASON,
  FAILED_REASON,
  answersSince,
} from "./intents"
import { atomically } from "./transaction"
import {
  clearConnectorSessionUnavailable,
  markConnectorSessionUnavailable,
} from "./connector-health"
import { appleDestination } from "./apple/destinations"
import { APPLE_CONNECTOR } from "./apple/apple-routes"
import { thingsDestination } from "./things/destinations"
import { THINGS_CONNECTOR } from "./things/things-routes"
import { MESSAGES_SEND_DESTINATION } from "./messages/destinations"
import { MESSAGES_CONNECTOR } from "./messages/routes"

/** Provider representation before the gate takes an immutable canonical snapshot. */
export type UpstreamRequest = { method: string; url: string; body: unknown }
export type WriteRequest = Readonly<{
  method: string
  url: string
  body: string
  connector: string
  operation: string
  intentKind: Intent["kind"]
  idempotencyKey: string
}>
export type UpstreamResult = {
  upstreamRef: string | null
  result: unknown
  /** An inverse the transport built from what the item held before. Stored, never returned. */
  inverse?: unknown
}

/** Gate-trusted adapters, registered at startup; never loaded from connector/model output. */
export interface UpstreamWriter {
  kind: Intent["kind"]
  /** Gate-owned adapter identity; never selected by kind alone. */
  connector: string
  buildRequest(
    this: void,
    intent: Intent
  ): UpstreamRequest | Promise<UpstreamRequest>
  /** Reconstruct all intent semantics from the exact method, URL and canonical body. */
  intentFromRequest(
    this: void,
    request: Readonly<UpstreamRequest>,
    connector?: string
  ): unknown
  inverse(this: void, intent: Intent, result: unknown): unknown
  /**
   * "bridge": the request goes to Proton Bridge through the gate's own IMAP and SMTP adapter
   * (#195), not over HTTPS, so its destination is one of BRIDGE_DESTINATIONS, not a pinned route.
   * "eventkit": only the apple-eventkit connector's four fixed native destinations; no network egress.
   * "things": only the things connector's fixed THINGS_DESTINATIONS; the write is an AppleScript run
   * in the owner's session (#1013), with no network egress.
   * "messages": only the messages connector's one fixed MESSAGES_SEND_DESTINATION; the send is an
   * AppleScript run in the owner's session through the session bridge (ADR 0017), with no network
   * egress.
   */
  channel?: "bridge" | "eventkit" | "things" | "messages"
}

/**
 * A write the gate refused to send after the claim, with a code of its own. The transport throws
 * it before any byte reaches the session bridge, so nothing was sent; the executor records the
 * intent as failed with `code`, not as an upstream error (ADR 0017, decision 12).
 */
export class WriteRefusedError extends Error {
  readonly code: string
  /** For an Undo that found the item changed: the parts it left, none of them put back. */
  readonly notPutBack: readonly NotPutBack[] | undefined
  constructor(code: string, notPutBack?: readonly NotPutBack[]) {
    super(`write refused: ${code}`)
    this.name = "WriteRefusedError"
    this.code = code
    this.notPutBack = notPutBack
  }
}

/**
 * The one destination each Bridge intent kind may name. The URL is a label for the adapter call,
 * not an address: the transport sends it to the configured loopback Bridge only.
 */
export const BRIDGE_DESTINATIONS = {
  "email.draft": "bridge:imap/append-draft",
  "email.send": "bridge:smtp/send",
  "email.reply": "bridge:smtp/send",
  "email.forward": "bridge:smtp/send",
  "email.trash": "bridge:imap/move-to-trash",
  "calendar.create": "bridge:smtp/send",
  "calendar.edit": "bridge:smtp/send",
  "calendar.delete": "bridge:smtp/send",
} as const satisfies Partial<Record<Intent["kind"], string>>

/** The connector that owns file writes; the file helper runs in the owner's session. */
const FILES_CONNECTOR = "files"

/** Whether `writers`, or the file helper for the files connector, runs a connector's kind. */
export function writerLookup(
  writers: readonly UpstreamWriter[]
): (kind: string, connector: string) => boolean {
  const known = new Set(writers.map((w) => `${w.connector}:${w.kind}`))
  return (kind, connector) =>
    connector === FILES_CONNECTOR || known.has(`${connector}:${kind}`)
}

/** The Bridge destination for `kind`, or undefined when Bridge does not run that kind. */
export function bridgeDestinationFor(kind: string): string | undefined {
  return Object.entries(BRIDGE_DESTINATIONS).find(
    ([entry]) => entry === kind
  )?.[1]
}

/**
 * Gate-internal credential-backed transport, separate from the read-only HTTP proxy. It may let a
 * `SessionUnavailableError` (wrapped as a `cause` or not) escape only when nothing of this request
 * was sent: the executor then releases the attempt and the approval stays usable (#893).
 */
export type WriteTransport = (request: WriteRequest) => Promise<UpstreamResult>
export type ExecutionResult =
  | { ok: true; upstreamRef: string | null; result: unknown }
  | { ok: false; code: string; notPutBack?: readonly NotPutBack[] }

type NotPutBack = GateNotPutBack["field"]

type Direction = "execute" | "undo"
type Stored = {
  kind: string
  json: string
  hash: string
  tier: string
  state: string
  injectionJson: string | null
}
type Ready = {
  connector: string
  operation: string
  intent: Intent
  writer: UpstreamWriter
  stored: Stored
  /** An Undo that runs a gate-made Things restore in place of an inverse intent. */
  restore?: ThingsRestore
}

type Prepared = {
  intent: Intent
  writer: UpstreamWriter
  request: WriteRequest
  stored: Stored
  restore?: ThingsRestore
}

function readIntent(db: DatabaseSync, id: string): Stored | undefined {
  const row = db.prepare("SELECT * FROM intents WHERE id = ?").get(id)
  if (row === undefined) return undefined
  return {
    kind: String(row["kind"]),
    json: String(row["payload_json"]),
    hash: String(row["payload_hash"]),
    tier: String(row["tier"]),
    state: String(row["state"]),
    injectionJson:
      row["injection_reasons_json"] === null
        ? null
        : String(row["injection_reasons_json"]),
  }
}

/** Whether eido keeps the way back for a step: one that ran by itself, or one a tap can undo. */
const keepsInverse = (stored: Stored): boolean =>
  stored.tier === "auto" || UNDOABLE_KINDS.includes(stored.kind)

function parse(text: string): unknown {
  return JSON.parse(text)
}

/** The lowercase hex SHA-256 of a file create's content as written to disk (UTF-8). */
function createdContentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

/**
 * Whether Undo of `original` refuses `storedInverse` as `unsafe_inverse` on every attempt (#416,
 * #832, #851). Undo runs with no new signature, so its inverse must be local, recoverable and
 * scoped to what the execution changed. Nothing that sends, trashes or deletes qualifies, and no
 * calendar change does: it notifies attendees. The one inverse that removes anything is a file
 * create's own file, moved to the helper's trash under a fresh name and only if its bytes still
 * hash to the created content; a trash of any other path, with another hash or none, or
 * after any other action, is refused. The executor decides with this function and Activity hides
 * Undo with it, so the two cannot disagree. An inverse that is neither an intent nor a file helper
 * request is not unsafe here: the executor refuses it as `invalid_inverse`.
 */
export function isUnsafeInverse(
  original: Intent,
  storedInverse: unknown
): boolean {
  const asIntent = validateIntent(storedInverse)
  if (asIntent.ok)
    return (
      /\.(send|forward|reply|trash|delete)$/i.test(asIntent.value.kind) ||
      /^calendar\./i.test(asIntent.value.kind)
    )
  const asFile = validateGateFileHelperRequest(storedInverse)
  return (
    asFile.ok &&
    asFile.value.op === "trash" &&
    !(
      original.kind === "file.create" &&
      asFile.value.path === original.args.path &&
      /^[0-9a-f-]{36}$/.test(asFile.value.trashName) &&
      asFile.value.contentSha256 === createdContentHash(original.args.content)
    )
  )
}

/**
 * The file Undo refusals that leave the attempt unclaimed, so the owner can clear the cause and
 * retry (#846). Each leaves nothing on disk written and clears by an owner action:
 *
 * - `unsafe_inverse` from a create's Undo (#832): the created file no longer holds the created
 *   bytes. The helper's trash checks this itself, in the same call that moves the file, and answers
 *   `content_changed` having moved nothing; the executor then releases the claim. It clears when
 *   the bytes are back. (A stored inverse that `isUnsafeInverse` refuses is refused earlier, on
 *   every attempt, and is not this case.)
 * - `file_exists`: a restore or move back finds its destination name taken in the parent folder's
 *   listing. It clears when the owner moves or renames that entry.
 * - `session_unavailable` (#893): the check's helper call could not reach the session bridge, so
 *   no byte of it was sent. It clears when the owner's session runs the bridge again.
 *
 * `file_exists` and the first `session_unavailable` come from read-only helper calls made before
 * the claim. Nothing else returns before the claim once the helper is involved. A failed listing, one that
 * does not show the name (also when truncated) and a collision that appears after the check go on
 * to the claimed write, and every outcome of that write, including the helper's own `exists`,
 * consumes the attempt, except `content_changed` above. Trash (a create's Undo) has no listing
 * check: it may create the trash folder before it renames, and its destination is a fresh name no
 * owner action collides with.
 */
export const UNCLAIMED_UNDO_REFUSALS = [
  "unsafe_inverse",
  "file_exists",
  "session_unavailable",
] as const
type UnclaimedUndoRefusal = (typeof UNCLAIMED_UNDO_REFUSALS)[number]

/**
 * Whether `name` is taken among `entries`, compared the way a case- and normalization-insensitive
 * volume (APFS by default) compares names, so the check never misses a collision the rename hits.
 */
function nameTaken(
  entries: readonly { name: string }[],
  name: string
): boolean {
  const key = (value: string) => value.normalize("NFC").toLowerCase()
  return entries.some((entry) => key(entry.name) === key(name))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function checkedIntent(value: unknown, expectedHash: string): Intent {
  const checked = validateIntent(value)
  if (!checked.ok || payloadHash(checked.value) !== expectedHash) {
    throw new Error("hash_mismatch")
  }
  return checked.value
}

function auditEvent(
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
function recorded(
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

/** The authenticated successful execution receipt used to derive a fresh restore proposal. */
export function executionReceipt(
  db: DatabaseSync,
  id: string
): UpstreamResult | undefined {
  try {
    return recorded(db, id, "execute")?.value
  } catch {
    return undefined
  }
}

/** Rebuild the destination from a pinned write route, never from an unvalidated authority. */
function writeDestination(
  db: DatabaseSync,
  connector: string,
  operationName: string,
  request: UpstreamRequest
): string {
  const raw = request.url
  if (!/^https:\/\//.test(raw) || /[\\\s]/.test(raw))
    throw new Error("invalid target")
  const url = new URL(raw)
  if (url.username || url.password || url.port || url.hash)
    throw new Error("invalid target")
  const rawPath = /^https:\/\/[^/?#]+([^?#]*)/.exec(raw)?.[1] ?? "/"
  if (/%(?:2f|5c|25)/i.test(rawPath)) throw new Error("invalid path")
  const path = decodeURIComponent(rawPath)
  if (
    path.split("/").some((part) => part === "." || part === "..") ||
    path.includes("//")
  )
    throw new Error("invalid path")
  const manifest = getPinnedManifest(db, connector)
  const host = manifest?.egress.hosts.find(
    (entry) => entry.host === url.hostname
  )
  if (
    host === undefined ||
    !host.methods.some((method) => method === request.method) ||
    !host.pathPrefixes.some(
      (prefix) =>
        path === prefix ||
        path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
    )
  )
    throw new Error("unpinned host route")
  const parts = path.split("/")
  const matching = (manifest?.operations ?? []).flatMap((operation) =>
    (operation.routes ?? [])
      .filter((route) => {
        const template = route.pathPattern.split("/")
        return (
          route.host === host.host &&
          route.method === request.method &&
          template.length === parts.length &&
          template.every((part, index) =>
            /^\{[A-Za-z][A-Za-z0-9_]*\}$/.test(part)
              ? parts[index] !== ""
              : parts[index] === part
          )
        )
      })
      .map((route) => ({ operation, route }))
  )
  // Several write operations may share one route: Gmail's batchModify carries mark read, label,
  // archive and trash, and the writer's strict decoder tells them apart. The intent's own
  // operation must pin the route exactly once, and a read operation sharing it is refused.
  const own = matching.filter(
    (candidate) => candidate.operation.name === operationName
  )
  const selected = own.length === 1 ? own[0] : undefined
  if (
    selected === undefined ||
    !matching.every((candidate) => candidate.operation.effect === "write")
  )
    throw new Error("unpinned write route")
  const safePath = selected.route.pathPattern
    .split("/")
    .map((part, index) =>
      /^\{[A-Za-z][A-Za-z0-9_]*\}$/.test(part)
        ? encodeURIComponent(parts[index] ?? "")
        : part
    )
    .join("/")
  const destination = new URL(`https://${selected.route.host}${safePath}`)
  // Preserve query semantics, but construct their bytes through URLSearchParams.
  for (const [key, value] of url.searchParams)
    destination.searchParams.append(key, value)
  return destination.href
}

/**
 * Bridge writes run only for the Proton connector whose pinned manifest uses a password and
 * declares no HTTP egress (Bridge is a local IMAP and SMTP service). A connector that fails this
 * is misconfigured, which is refused on its own code rather than reported as tampering.
 */
function bridgeConfigured(db: DatabaseSync, connector: string): boolean {
  const manifest = getPinnedManifest(db, connector)
  return (
    (connector === PROTON_CONNECTOR ||
      connector === PROTON_CALENDAR_CONNECTOR) &&
    manifest?.auth.type === "password" &&
    manifest.egress.hosts.length === 0
  )
}

/** The one destination of a Bridge intent kind; any other request is not the approved one. */
function bridgeDestination(
  kind: Intent["kind"],
  request: UpstreamRequest
): string {
  const destination = bridgeDestinationFor(kind)
  if (
    destination === undefined ||
    request.method !== "POST" ||
    request.url !== destination
  )
    throw new Error("unpinned bridge route")
  return destination
}

function eventkitConfigured(db: DatabaseSync, connector: string): boolean {
  const manifest = getPinnedManifest(db, connector)
  return (
    connector === APPLE_CONNECTOR &&
    manifest?.auth.type === "macos-eventkit" &&
    manifest.egress.hosts.length === 0 &&
    (manifest.egress.local?.length ?? 0) === 0
  )
}

function eventkitDestination(
  kind: Intent["kind"],
  operation: string,
  request: UpstreamRequest
): string {
  const destination = appleDestination(kind)
  if (
    destination === undefined ||
    request.method !== "POST" ||
    request.url !== destination ||
    destination !== `eventkit:${operation}`
  ) {
    throw new Error("unpinned EventKit route")
  }
  return destination
}

/**
 * Things writes run only for the things connector whose pinned manifest uses macOS Automation and
 * declares no egress: the scripts drive the local Things app and reach no network.
 */
function thingsConfigured(db: DatabaseSync, connector: string): boolean {
  const manifest = getPinnedManifest(db, connector)
  return (
    connector === THINGS_CONNECTOR &&
    manifest?.auth.type === "macos-automation" &&
    manifest.egress.hosts.length === 0 &&
    (manifest.egress.local?.length ?? 0) === 0
  )
}

/**
 * Messages sends run only for the messages connector whose pinned manifest uses Full Disk Access
 * (the reader's grant) and declares no egress: the send drives the local Messages app and reaches
 * no network.
 */
function messagesConfigured(db: DatabaseSync, connector: string): boolean {
  const manifest = getPinnedManifest(db, connector)
  return (
    connector === MESSAGES_CONNECTOR &&
    manifest?.auth.type === "macos-full-disk-access" &&
    manifest.egress.hosts.length === 0 &&
    (manifest.egress.local?.length ?? 0) === 0
  )
}

/** The one destination of `messages.send`, which must name the operation it is pinned to. */
function messagesWriteDestination(
  kind: Intent["kind"],
  operation: string,
  request: UpstreamRequest
): string {
  if (
    kind !== "messages.send" ||
    request.method !== "POST" ||
    request.url !== MESSAGES_SEND_DESTINATION ||
    MESSAGES_SEND_DESTINATION !== `messages:${operation}`
  )
    throw new Error("unpinned Messages route")
  return MESSAGES_SEND_DESTINATION
}

/** The one destination of a Things intent kind, which must name the operation it is pinned to. */
function thingsWriteDestination(
  kind: Intent["kind"],
  operation: string,
  request: UpstreamRequest
): string {
  const destination = thingsDestination(kind)
  if (
    destination === undefined ||
    request.method !== "POST" ||
    request.url !== destination ||
    destination !== `things:${operation}`
  )
    throw new Error("unpinned Things route")
  return destination
}

export function createExecutor(
  db: DatabaseSync,
  writers: readonly UpstreamWriter[],
  transport: WriteTransport,
  files?: FileHelper,
  /** Whether the conversation a reply answers moved on since it was proposed; absent, none is asked. */
  moved?: ConversationCheck
): {
  execute(id: string): Promise<ExecutionResult>
  undo(id: string): Promise<ExecutionResult>
} {
  const registry = new Map<string, UpstreamWriter>()
  const writerKey = (kind: string, connector: string) => `${connector}:${kind}`
  for (const writer of writers) {
    const key = writerKey(writer.kind, writer.connector)
    if (registry.has(key)) throw new Error("duplicate writer kind")
    registry.set(key, writer)
  }

  /** Whether a run claimed this write: from then on its call may have gone out. */
  const claimed = (id: string, direction: Direction): boolean =>
    db
      .prepare(
        "SELECT 1 FROM execution_attempts WHERE intent_id=? AND direction=?"
      )
      .get(id, direction) !== undefined

  const refuse = (
    id: string,
    direction: Direction,
    code: string
  ): ExecutionResult => {
    auditEvent(db, id, `${direction}.refused.${code}`, { reason: code })
    return { ok: false, code }
  }

  const fail = (
    id: string,
    direction: Direction,
    code: string
  ): ExecutionResult =>
    atomically(db, () => {
      const stored = readIntent(db, id)
      if (direction === "execute" && stored !== undefined) {
        db.prepare(
          "UPDATE intents SET state='failed' WHERE id=? AND state IN ('approved','proposed')"
        ).run(id)
      }
      auditEvent(
        db,
        id,
        code === "hash_mismatch"
          ? "alert.hash_mismatch"
          : `${direction}.failed.${code}`,
        { reason: code },
        stored === undefined
          ? undefined
          : {
              from: stored.state,
              to:
                direction === "execute" &&
                ["approved", "proposed"].includes(stored.state)
                  ? "failed"
                  : stored.state,
              reason: code,
            }
      )
      return { ok: false, code }
    })

  /**
   * Stops a write whose stored intent, or the request built from it, is not what was approved. This
   * run has claimed nothing and sent nothing. When an earlier run holds the claim its call may have
   * gone out, so the intent is not failed: the outcome stays unknown and the owner settles it.
   */
  const mismatch = (id: string, direction: Direction): ExecutionResult =>
    atomically(db, () => {
      if (!claimed(id, direction)) return fail(id, direction, "hash_mismatch")
      auditEvent(db, id, "alert.hash_mismatch", { reason: "hash_mismatch" })
      return refuse(id, direction, "outcome_unresolved")
    })

  /**
   * The claimed write was certainly not sent: the session bridge was not reached before any byte
   * of the request was written (#893). The claim is released with the refusal, so the same
   * approval or Undo runs once the bridge is back. Any other failure keeps the claim.
   *
   * It also marks `connector` unavailable (#996), as a read that hits the same error does (#828),
   * so a connector whose only traffic is writes does not look healthy while the owner is signed
   * out. The mark is no breaker failure: health, the failure count and the backoff are untouched.
   * A later executed write or Undo through the connector clears it.
   */
  const unsent = (
    id: string,
    direction: Direction,
    connector: string
  ): ExecutionResult =>
    atomically(db, () => {
      db.prepare(
        "DELETE FROM execution_attempts WHERE intent_id=? AND direction=?"
      ).run(id, direction)
      markConnectorSessionUnavailable(db, connector)
      return refuse(id, direction, "session_unavailable")
    })

  /** As `unsent`, for a write whose service was never reached: the owner can retry it. */
  const unreached = (id: string, direction: Direction): ExecutionResult =>
    atomically(db, () => {
      db.prepare(
        "DELETE FROM execution_attempts WHERE intent_id=? AND direction=?"
      ).run(id, direction)
      if (direction === "execute") auditEvent(db, id, CLAIM_RELEASED, {})
      return refuse(id, direction, "connector_unavailable")
    })

  /**
   * The request was sent and the gate gave up waiting for the answer (#893): the write may have
   * happened. It is recorded as outcome unknown, not as failed; the claim stays, so it is never
   * run again, and the state is left as it was, since nothing proves either outcome.
   */
  const unknown = (id: string, direction: Direction): ExecutionResult =>
    atomically(db, () => {
      const stored = readIntent(db, id)
      auditEvent(
        db,
        id,
        `${direction}.outcome_unknown`,
        { reason: "outcome_unknown" },
        stored === undefined
          ? undefined
          : { from: stored.state, to: stored.state, reason: "outcome_unknown" }
      )
      return { ok: false, code: "outcome_unknown" }
    })

  /**
   * An Undo of a change to Things that wrote nothing: nothing of the item reads as eido left it any
   * more, or it could not be read. As for a file create's `content_changed`, the claim is released,
   * so a repeated Undo looks again and does not answer as a write that may have run.
   */
  const nothingUndone = (id: string, error: WriteRefusedError) =>
    atomically(db, (): ExecutionResult => {
      db.prepare(
        "DELETE FROM execution_attempts WHERE intent_id=? AND direction='undo'"
      ).run(id)
      return {
        ...refuse(id, "undo", error.code),
        ...(error.notPutBack === undefined
          ? {}
          : { notPutBack: error.notPutBack }),
      }
    })

  /** Where a write that threw goes: released, unknown, or failed with `code`. */
  const thrown = (
    id: string,
    direction: Direction,
    error: unknown,
    code: string,
    connector: string
  ): ExecutionResult =>
    sentNothing(error)
      ? unsent(id, direction, connector)
      : error instanceof NothingSentError
        ? unreached(id, direction)
        : outcomeUnknown(error)
          ? unknown(id, direction)
          : direction === "undo" &&
              error instanceof WriteRefusedError &&
              ["item_changed", "item_unreadable"].includes(error.code)
            ? nothingUndone(id, error)
            : fail(
                id,
                direction,
                error instanceof WriteRefusedError ? error.code : code
              )

  /**
   * The answer for a step that may not run now. One whose proposer the owner has since closed ends
   * there, and so does one that lapsed and a resend whose change was asked for again; any other
   * stays as it is.
   */
  const notAllowed = (
    id: string,
    stored: Stored,
    intent: Intent
  ): ExecutionResult | undefined => {
    const problem = runProblem(db, { id, ...stored }, intent)
    if (problem === undefined) return undefined
    return problem === CLOSED_REASON ||
      problem === AGAIN_REASON ||
      isLapseReason(problem)
      ? fail(id, "execute", problem)
      : refuse(id, "execute", problem)
  }

  function prepare(id: string, direction: Direction): Ready | ExecutionResult {
    const stored = readIntent(db, id)
    if (stored === undefined) return refuse(id, direction, "not_found")
    if (direction === "execute") {
      if (
        stored.tier === "forbidden" ||
        !(
          stored.state === "approved" ||
          (stored.state === "proposed" && stored.tier === "auto")
        )
      ) {
        return refuse(id, direction, "invalid_state")
      }
    } else if (
      stored.state !== "executed" ||
      !["auto", "approval"].includes(stored.tier) ||
      !keepsInverse(stored)
    ) {
      return refuse(id, direction, "undo_not_allowed")
    }
    if (claimed(id, direction))
      return refuse(id, direction, "outcome_unresolved")
    let intent: Intent
    try {
      intent = checkedIntent(parse(stored.json), stored.hash)
      if (stored.kind !== intent.kind || canonicalize(intent) !== stored.json)
        throw new Error("hash_mismatch")
    } catch {
      return mismatch(id, direction)
    }
    if (direction === "execute") {
      const refused = notAllowed(id, stored, intent)
      if (refused !== undefined) return refused
    }
    let restore: ThingsRestore | undefined
    if (direction === "undo") {
      let previous
      try {
        previous = recorded(db, id, "execute")
      } catch {
        return refuse(id, direction, "record_mismatch")
      }
      if (previous?.inverse === null || previous === undefined)
        return refuse(id, direction, "no_inverse")
      const gateMade = validateThingsRestore(previous.inverse)
      if (gateMade.ok) {
        // Bound to the change it undoes: its kind and the id the write returned. The intent
        // stays the original one, so the connector, operation and destination are its own.
        if (
          gateMade.value.for !== intent.kind ||
          gateMade.value.id !== previous.value.upstreamRef
        )
          return refuse(id, direction, "invalid_inverse")
        restore = gateMade.value
      } else {
        const inverse = validateIntent(previous.inverse)
        if (!inverse.ok) return refuse(id, direction, "invalid_inverse")
        if (isUnsafeInverse(intent, previous.inverse))
          return refuse(id, direction, "unsafe_inverse")
        if (
          "connector" in intent &&
          (!("connector" in inverse.value) ||
            inverse.value.connector !== intent.connector)
        )
          return refuse(id, direction, "invalid_inverse")
        intent = inverse.value
      }
    }
    if (direction === "execute" && intent.kind === "email.untrash") {
      const source = readIntent(db, intent.args.sourceIntentId)
      let original: Intent | undefined
      let receipt: UpstreamResult | undefined
      try {
        if (source !== undefined)
          original = checkedIntent(parse(source.json), source.hash)
        receipt = executionReceipt(db, intent.args.sourceIntentId)
      } catch {
        return refuse(id, direction, "invalid_restore_source")
      }
      const prior = isRecord(receipt?.result)
        ? receipt.result["priorLabels"]
        : undefined
      const supplied = intent.args.priorLabels
      if (
        source?.kind !== "email.trash" ||
        source.state !== "executed" ||
        original?.kind !== "email.trash" ||
        !("connector" in original) ||
        original.connector !== intent.connector ||
        !isRecord(prior) ||
        !Array.isArray(original.args.messageIds) ||
        original.args.messageIds.length !== supplied.length ||
        intent.args.messageIds.length !== original.args.messageIds.length ||
        !original.args.messageIds.every(
          (messageId, index) => intent.args.messageIds[index] === messageId
        ) ||
        !original.args.messageIds.every((messageId, index) => {
          const row = supplied[index]
          const labels = prior[messageId]
          return (
            row?.messageId === messageId &&
            Array.isArray(labels) &&
            labels.length === row.labels.length &&
            labels.every((label, i) => label === row.labels[i])
          )
        })
      )
        return refuse(id, direction, "invalid_restore_source")
    }
    // Stored pre-binding email intents have no authenticated destination; refuse rather than
    // redirect them after another connector is pinned or the original is disabled.
    if (intent.kind.startsWith("email.") && !("connector" in intent))
      return refuse(id, direction, "connector_unavailable")
    let connector: string
    let operation: string
    try {
      const bindings = intentBindings(db, intent.kind).filter(
        (binding) =>
          !("connector" in intent) || binding.connector === intent.connector
      )
      const binding = bindings.length === 1 ? bindings[0] : undefined
      const pinned =
        binding === undefined
          ? undefined
          : pinnedOperation(db, binding.connector, binding.operation)
      const health =
        binding === undefined
          ? undefined
          : db
              .prepare("SELECT health FROM connectors WHERE name=?")
              .get(binding.connector)?.["health"]
      if (
        binding === undefined ||
        pinned?.effect !== "write" ||
        health === "open"
      )
        return refuse(id, direction, "connector_unavailable")
      connector = binding.connector
      operation = binding.operation
    } catch {
      return refuse(id, direction, "connector_unavailable")
    }
    const writer = registry.get(writerKey(intent.kind, connector))
    if (writer === undefined) return refuse(id, direction, "unknown_writer")
    if (writer.channel === "bridge" && !bridgeConfigured(db, connector))
      return refuse(id, direction, "connector_misconfigured")
    if (writer.channel === "eventkit" && !eventkitConfigured(db, connector))
      return refuse(id, direction, "connector_misconfigured")
    if (writer.channel === "things" && !thingsConfigured(db, connector))
      return refuse(id, direction, "connector_misconfigured")
    if (writer.channel === "messages" && !messagesConfigured(db, connector))
      return refuse(id, direction, "connector_misconfigured")
    if (restore !== undefined && writer.channel !== "things")
      return refuse(id, direction, "invalid_inverse")
    return {
      intent,
      writer,
      stored,
      connector,
      operation,
      ...(restore === undefined ? {} : { restore }),
    }
  }

  async function build(
    id: string,
    direction: Direction,
    ready: Ready
  ): Promise<Prepared | ExecutionResult> {
    const { intent, writer, stored, connector, operation, restore } = ready
    let request: WriteRequest
    try {
      const expectedHash =
        direction === "execute" ? stored.hash : payloadHash(intent)
      const built = await writer.buildRequest(intent)
      // Strings and canonical body bytes are copied before the projection or asynchronous call.
      const snapshot = Object.freeze({
        method: built.method,
        url: built.url,
        body: canonicalize(restore ?? built.body),
      })
      const destination =
        writer.channel === "bridge"
          ? bridgeDestination(intent.kind, snapshot)
          : writer.channel === "eventkit"
            ? eventkitDestination(intent.kind, operation, snapshot)
            : writer.channel === "things"
              ? thingsWriteDestination(intent.kind, operation, snapshot)
              : writer.channel === "messages"
                ? messagesWriteDestination(intent.kind, operation, snapshot)
                : writeDestination(db, connector, operation, snapshot)
      if (destination !== snapshot.url) throw new Error("noncanonical target")
      const decoded = await writer.intentFromRequest(
        Object.freeze({ ...snapshot, body: parse(snapshot.body) }),
        connector
      )
      // A restore is no intent: its bytes must be exactly the stored inverse's.
      if (restore === undefined) checkedIntent(decoded, expectedHash)
      else if (snapshot.body !== canonicalize(restore))
        throw new Error("hash_mismatch")
      request = Object.freeze({
        ...snapshot,
        url: destination,
        connector,
        operation,
        intentKind: intent.kind,
        idempotencyKey: direction === "execute" ? id : `${id}:undo`,
      })
    } catch {
      return mismatch(id, direction)
    }
    return atomically(db, () => {
      // Authority may change while MIME preparation is awaiting. Validate it again before
      // claiming an attempt or allowing the transport to perform an external write.
      const current = prepare(id, direction)
      if ("ok" in current) return current
      if (
        JSON.stringify(current.stored) !== JSON.stringify(stored) ||
        current.connector !== connector ||
        current.operation !== operation ||
        current.writer !== writer ||
        payloadHash(current.intent) !== payloadHash(intent) ||
        payloadHash(current.restore ?? null) !== payloadHash(restore ?? null)
      ) {
        return refuse(id, direction, "invalid_state")
      }
      const claim = db
        .prepare(
          "INSERT OR IGNORE INTO execution_attempts(intent_id,direction,started_at) VALUES (?,?,?)"
        )
        .run(id, direction, new Date().toISOString())
      if (Number(claim.changes) !== 1)
        return refuse(id, direction, "outcome_unresolved")
      auditEvent(db, id, `${direction}.started`, {
        request_hash: payloadHash(request),
      })
      return {
        intent,
        writer,
        request,
        stored,
        ...(restore === undefined ? {} : { restore }),
      }
    })
  }

  type FileIntent = Extract<
    Intent,
    { kind: "file.create" | "file.rename" | "file.move" | "file.delete" }
  >

  function fileIntent(intent: Intent): intent is FileIntent {
    return (
      intent.kind === "file.create" ||
      intent.kind === "file.rename" ||
      intent.kind === "file.move" ||
      intent.kind === "file.delete"
    )
  }

  function moveDestination(
    intent: Extract<FileIntent, { kind: "file.rename" | "file.move" }>
  ): string {
    if (intent.kind === "file.move") return intent.args.toPath
    // A rename is one component, never a move or a platform-specific path alias.
    if (
      !intent.args.newName ||
      /[\\/:\x00]/.test(intent.args.newName) ||
      [".", ".."].includes(intent.args.newName)
    )
      throw new Error("invalid_path")
    const parent = intent.args.path.slice(
      0,
      Math.max(0, intent.args.path.lastIndexOf("/") + 1)
    )
    return `${parent}${intent.args.newName}`
  }

  /**
   * The read-only checks a file Undo makes before its attempt is claimed. A refusal here leaves the
   * attempt unclaimed (see `UNCLAIMED_UNDO_REFUSALS`); `undefined` means go on to the claim.
   */
  async function undoPreWriteRefusal(ready: {
    intent: FileIntent
    root: GateFileRoot
    inverse: GateFileHelperRequest | undefined
    helper: FileHelper
  }): Promise<UnclaimedUndoRefusal | undefined> {
    const { root, inverse, helper } = ready
    // A create's Undo has no check here: its trash carries the hash of the created bytes and the
    // helper compares them in the same call that moves the file, so no write can land between a
    // check and the move.
    if (inverse?.op === "trash") return undefined
    // A restore or move back never replaces an entry (#846): a destination name already taken in
    // its folder is refused here, before the claim, so the owner can clear it and retry. Only a
    // listing that shows the name proves the collision; anything else goes on to the claimed write,
    // whose no-replace rename still refuses a collision, consuming the attempt.
    const destination =
      inverse?.op === "restore"
        ? inverse.path
        : inverse?.op === "move"
          ? inverse.to
          : undefined
    if (destination === undefined) return undefined
    const slash = destination.lastIndexOf("/")
    try {
      const reply = await helper({
        op: "list",
        root,
        path: slash < 0 ? "" : destination.slice(0, slash),
      })
      return reply.ok &&
        reply.op === "list" &&
        nameTaken(reply.entries, destination.slice(slash + 1))
        ? "file_exists"
        : undefined
    } catch (error) {
      // The write would not reach the bridge either; refusing here keeps the Undo unclaimed.
      return sentNothing(error) ? "session_unavailable" : undefined
    }
  }

  /** Files have no HTTP destination: authority is the signed root plus the pinned native helper. */
  async function runFile(
    id: string,
    direction: Direction
  ): Promise<ExecutionResult> {
    const ready = atomically(db, () => {
      try {
        const existing = recorded(db, id, direction)
        if (existing !== undefined) {
          auditEvent(db, id, `${direction}.replayed`, {
            result_hash: payloadHash(existing.value.result),
          })
          return { ok: true as const, ...existing.value }
        }
      } catch {
        return refuse(id, direction, "record_mismatch")
      }
      // A claimed Undo is never run again, nor its pre-write checks: its outcome is unknown.
      if (direction === "undo" && claimed(id, direction))
        return refuse(id, direction, "outcome_unresolved")
      const stored = readIntent(db, id)
      if (stored === undefined) return refuse(id, direction, "not_found")
      let intent: Intent
      try {
        intent = checkedIntent(parse(stored.json), stored.hash)
        if (stored.kind !== intent.kind || canonicalize(intent) !== stored.json)
          throw new Error("hash_mismatch")
      } catch {
        return mismatch(id, direction)
      }
      if (!fileIntent(intent)) return refuse(id, direction, "invalid_state")
      if (
        direction === "execute"
          ? stored.state !== "approved"
          : stored.state !== "executed"
      )
        return refuse(id, direction, "invalid_state")
      if (stored.tier === "forbidden")
        return refuse(id, direction, "invalid_state")
      if (direction === "undo" && !keepsInverse(stored))
        return refuse(id, direction, "undo_not_allowed")
      if (
        direction === "undo" &&
        stored.tier === "approval" &&
        !ownerApproved(db, { id, ...stored }, intent.kind)
      )
        return refuse(id, direction, "missing_approval")
      if (direction === "execute") {
        const refused = notAllowed(id, stored, intent)
        if (refused !== undefined) return refused
      }
      if (files === undefined)
        return refuse(id, direction, "file_helper_unavailable")
      const bindings = intentBindings(db, intent.kind)
      const binding = bindings.length === 1 ? bindings[0] : undefined
      if (
        binding?.connector !== FILES_CONNECTOR ||
        pinnedOperation(db, binding.connector, binding.operation)?.effect !==
          "write" ||
        db
          .prepare("SELECT health FROM connectors WHERE name=?")
          .get(binding.connector)?.["health"] === "open"
      )
        return refuse(id, direction, "connector_unavailable")
      const root = approvedFileRoot(db, intent.args.root)
      if (root === undefined) return refuse(id, direction, "root_not_allowed")
      let inverse: GateFileHelperRequest | undefined
      if (direction === "undo") {
        let previous
        try {
          previous = recorded(db, id, "execute")
        } catch {
          return refuse(id, direction, "record_mismatch")
        }
        if (previous === undefined || previous.inverse === null)
          return refuse(id, direction, "no_inverse")
        const checked = validateGateFileHelperRequest(previous.inverse)
        if (
          !checked.ok ||
          !("root" in checked.value) ||
          payloadHash(checked.value.root) !== payloadHash(root)
        )
          return refuse(id, direction, "invalid_inverse")
        const candidate = checked.value
        if (isUnsafeInverse(intent, previous.inverse))
          return refuse(id, direction, "unsafe_inverse")
        // No caller-selected inverse: bind every field to the original action and authenticated receipt.
        const result = previous.value.result
        const matching =
          intent.kind === "file.create"
            ? candidate.op === "trash"
            : intent.kind === "file.delete"
              ? candidate.op === "restore" &&
                candidate.path === intent.args.path &&
                isRecord(result) &&
                candidate.trashName === result["trashName"]
              : candidate.op === "move" &&
                candidate.from === moveDestination(intent) &&
                candidate.to === intent.args.path
        const receiptRoot = isRecord(result)
          ? validateGateFileRoots({
              roots: [{ id: intent.args.root, root: result["root"] }],
            })
          : undefined
        if (
          !matching ||
          !receiptRoot?.ok ||
          payloadHash(receiptRoot.value.roots[0]?.root) !== payloadHash(root)
        )
          return refuse(id, direction, "invalid_inverse")
        inverse = candidate
      }
      return { stored, intent, root, inverse, helper: files }
    })
    if ("ok" in ready) return ready
    if (direction === "undo") {
      const blocked = await undoPreWriteRefusal(ready)
      if (blocked === "session_unavailable")
        return atomically(db, () => {
          markConnectorSessionUnavailable(db, FILES_CONNECTOR)
          return refuse(id, direction, blocked)
        })
      if (blocked !== undefined) return refuse(id, direction, blocked)
    }
    const prepared = atomically(db, () => {
      const claim = db
        .prepare(
          "INSERT OR IGNORE INTO execution_attempts(intent_id,direction,started_at) VALUES (?,?,?)"
        )
        .run(id, direction, new Date().toISOString())
      if (Number(claim.changes) !== 1)
        return refuse(id, direction, "outcome_unresolved")
      auditEvent(db, id, `${direction}.started`, {
        request_hash: payloadHash({
          intent: ready.intent,
          inverse: ready.inverse ?? null,
          root: ready.root,
        }),
      })
      return ready
    })
    if ("ok" in prepared) return prepared
    let response: UpstreamResult
    let inverse: GateFileHelperRequest | null = null
    try {
      const { intent, root, helper } = prepared
      if (direction === "undo") {
        if (prepared.inverse === undefined)
          return fail(id, direction, "invalid_inverse")
        let reply: GateFileHelperResponse
        try {
          reply = await helper(prepared.inverse)
        } catch (error) {
          return thrown(
            id,
            direction,
            error,
            "file_helper_failed",
            FILES_CONNECTOR
          )
        }
        // The entry at a created file's path is no longer that file (other bytes, gone, or a link)
        // and the helper moved nothing: release the claim, as for an unsent write, so the Undo can
        // run once the bytes are back.
        if (
          !reply.ok &&
          intent.kind === "file.create" &&
          (reply.code === "content_changed" ||
            reply.code === "not_found" ||
            reply.code === "symlink")
        )
          return atomically(db, () => {
            db.prepare(
              "DELETE FROM execution_attempts WHERE intent_id=? AND direction=?"
            ).run(id, direction)
            return refuse(id, direction, "unsafe_inverse")
          })
        if (!reply.ok || reply.op !== prepared.inverse.op)
          return fail(
            id,
            direction,
            reply.ok ? "file_helper_failed" : `file_${reply.code}`
          )
        inverse = prepared.inverse
        response = { upstreamRef: null, result: { undone: true } }
      } else {
        const rootId = intent.args.root
        const outcome =
          intent.kind === "file.create"
            ? await createFile(db, helper, {
                rootId,
                path: intent.args.path,
                content: Buffer.from(intent.args.content, "utf8"),
              })
            : intent.kind === "file.delete"
              ? await trashFile(db, helper, { rootId, path: intent.args.path })
              : await moveFile(db, helper, {
                  rootId,
                  from: intent.args.path,
                  to: moveDestination(intent),
                })
        if (!outcome.ok)
          return outcome.code === "session_unavailable"
            ? unsent(id, direction, FILES_CONNECTOR)
            : outcome.code === "outcome_unknown"
              ? unknown(id, direction)
              : fail(id, direction, `file_${outcome.code}`)
        const trashName =
          "trashName" in outcome && typeof outcome.trashName === "string"
            ? outcome.trashName
            : undefined
        inverse =
          intent.kind === "file.create"
            ? {
                op: "trash",
                root,
                path: intent.args.path,
                trashName: randomUUID(),
                contentSha256: createdContentHash(intent.args.content),
              }
            : intent.kind === "file.delete"
              ? trashName === undefined
                ? null
                : { op: "restore", root, path: intent.args.path, trashName }
              : {
                  op: "move",
                  root,
                  from: moveDestination(intent),
                  to: intent.args.path,
                }
        if (inverse === null) return fail(id, direction, "file_helper_failed")
        response = {
          upstreamRef: null,
          result: { root, ...(trashName === undefined ? {} : { trashName }) },
        }
      }
    } catch {
      return fail(id, direction, "file_helper_failed")
    }
    return atomically(db, () => {
      const current = readIntent(db, id)
      if (
        current?.hash !== prepared.stored.hash ||
        current.json !== prepared.stored.json ||
        current.state !== prepared.stored.state ||
        current.tier !== prepared.stored.tier
      )
        return fail(id, direction, "changed_during_execution")
      const seq = auditEvent(
        db,
        id,
        direction,
        {
          upstream_ref: response.upstreamRef,
          result: response.result,
          inverse,
        },
        {
          from: current.state,
          to: "executed",
          reason: direction === "undo" ? "undone" : null,
        }
      )
      if (direction === "execute") {
        db.prepare(
          "INSERT INTO executions(intent_id,upstream_ref,result,inverse_op,audit_seq) VALUES (?,?,?,?,?)"
        ).run(
          id,
          response.upstreamRef,
          canonicalize(response.result),
          canonicalize(inverse),
          seq
        )
        db.prepare("UPDATE intents SET state='executed' WHERE id=?").run(id)
      } else
        db.prepare(
          "INSERT INTO execution_undos(intent_id,upstream_ref,result,audit_seq) VALUES (?,?,?,?)"
        ).run(id, response.upstreamRef, canonicalize(response.result), seq)
      clearConnectorSessionUnavailable(db, FILES_CONNECTOR)
      return { ok: true, ...response }
    })
  }

  /**
   * The answer for an approved reply whose conversation moved on since it was proposed, which ends
   * there, or cannot be read, which keeps its approval. Nothing has been claimed or sent by this run.
   */
  async function movedOn(
    id: string,
    { intent }: Ready,
    check: ConversationCheck
  ): Promise<ExecutionResult | undefined> {
    let on: boolean | undefined
    try {
      on = await check(intent, answersSince(db, id))
    } catch {
      on = undefined
    }
    if (on === false) return undefined
    return atomically(db, () => {
      // Another run may have sent this same reply meanwhile, and that is what the check then saw.
      const current = prepare(id, "execute")
      if ("ok" in current) return current
      return on === undefined
        ? refuse(id, "execute", "connector_unavailable")
        : fail(id, "execute", "lapsed_moved_on")
    })
  }

  async function run(
    id: string,
    direction: Direction
  ): Promise<ExecutionResult> {
    if (readIntent(db, id)?.kind.startsWith("file."))
      return runFile(id, direction)
    const ready = atomically(db, () => {
      try {
        const existing = recorded(db, id, direction)
        if (existing !== undefined) {
          auditEvent(db, id, `${direction}.replayed`, {
            result_hash: payloadHash(existing.value.result),
          })
          return { ok: true as const, ...existing.value }
        }
      } catch {
        return refuse(id, direction, "record_mismatch")
      }
      return prepare(id, direction)
    })
    if ("ok" in ready) return ready
    if (
      direction === "execute" &&
      moved !== undefined &&
      answersConversation(ready.intent.kind)
    ) {
      const stopped = await movedOn(id, ready, moved)
      if (stopped !== undefined) return stopped
    }
    const prepared = await build(id, direction, ready)
    if ("ok" in prepared) return prepared
    let response: UpstreamResult
    let inverse: unknown = null
    let received: UpstreamResult
    try {
      received = await transport(prepared.request)
    } catch (error) {
      return thrown(
        id,
        direction,
        error,
        FAILED_REASON,
        prepared.request.connector
      )
    }
    try {
      // Snapshot adapter results too: later mutations cannot change the audit-bound result.
      response = {
        upstreamRef: received.upstreamRef,
        result: parse(canonicalize(received.result)),
      }
      if (
        response.upstreamRef !== null &&
        typeof response.upstreamRef !== "string"
      )
        throw new Error("bad upstream reference")
      const things = prepared.writer.channel === "things"
      if (direction === "execute" && keepsInverse(prepared.stored)) {
        const gateMade = things
          ? validateThingsRestore(received.inverse)
          : undefined
        const candidate =
          gateMade?.ok === true
            ? gateMade.value
            : prepared.writer.inverse(prepared.intent, response.result)
        if (candidate !== null) {
          const checked =
            gateMade?.ok === true ? gateMade : validateIntent(candidate)
          if (!checked.ok) throw new Error("invalid inverse")
          inverse = parse(canonicalize(checked.value))
        }
      } else if (direction === "undo") {
        inverse = prepared.restore ?? prepared.intent
      }
    } catch {
      return fail(id, direction, FAILED_REASON)
    }
    return atomically(db, () => {
      const current = readIntent(db, id)
      if (
        current?.hash !== prepared.stored.hash ||
        current.json !== prepared.stored.json ||
        current.state !== prepared.stored.state ||
        current.tier !== prepared.stored.tier
      ) {
        return fail(id, direction, "changed_during_execution")
      }
      const seq = auditEvent(
        db,
        id,
        direction,
        {
          upstream_ref: response.upstreamRef,
          result: response.result,
          inverse,
        },
        {
          from: current.state,
          to: "executed",
          reason: direction === "undo" ? "undone" : null,
        }
      )
      if (direction === "execute") {
        db.prepare(
          "INSERT INTO executions(intent_id,upstream_ref,result,inverse_op,audit_seq) VALUES (?,?,?,?,?)"
        ).run(
          id,
          response.upstreamRef,
          canonicalize(response.result),
          inverse === null ? null : canonicalize(inverse),
          seq
        )
        db.prepare("UPDATE intents SET state='executed' WHERE id=?").run(id)
      } else {
        db.prepare(
          "INSERT INTO execution_undos(intent_id,upstream_ref,result,audit_seq) VALUES (?,?,?,?)"
        ).run(id, response.upstreamRef, canonicalize(response.result), seq)
      }
      clearConnectorSessionUnavailable(db, prepared.request.connector)
      return { ok: true, ...response }
    })
  }
  return { execute: (id) => run(id, "execute"), undo: (id) => run(id, "undo") }
}
