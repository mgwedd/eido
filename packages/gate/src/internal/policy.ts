import { createHash } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { INTENT_KINDS, validateGateOwnerConfiguration } from "@eido/schemas"
import type {
  ConnectorOperation,
  ConnectorTier,
  GateOwnerConfiguration,
  GatePermissionList,
  Intent,
} from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { approvedFileRoot } from "./files/file-roots"
import { approvedMessagesAllowlist } from "./messages/allowlist"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import { withControlView } from "./control-checkpoint"
import type { ControlView } from "./control-checkpoint"
import {
  approvedControlValue,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type {
  ControlAuthorization,
  PreparedControlApproval,
} from "./control-approvals"
import {
  hasDisabledIntentBinding,
  getConnectorState,
  intentBindings,
  pinnedOperation,
} from "./connectors"
import {
  SENSITIVITY_DEFAULT_PATH,
  SENSITIVITY_OVERLAY_FILE,
  approvedSensitivityOverlay,
  isDeterministicSensitive,
  isIntentSensitive,
  mergeSensitivity,
  readSensitivityOverlayFile,
  readShippedSensitivity,
  prepareSensitivityChange,
  setSensitivityOverrides,
} from "./sensitivity"
import type { SensitivityConfig, SensitivityOverlay } from "./sensitivity"

// The permission table. The gate ships a versioned default; a signed owner override
// changes the tier of single kinds. Effective tier: overlay entry, else shipped entry,
// else the pinned operation's defaultTier. Guards that no config can lift: auto needs an
// operation the pinned manifest marks reversible, a kind with no pinned operation is forbidden,
// guests other than the owner force approval, and a file root outside the allowed list is
// forbidden. For an edit or a delete, the guests are the event's stored attendees together with
// the proposed ones; attendees that cannot be read force approval. Operations are read only
// through pinnedOperation, so a disabled connector exposes nothing. Origin is applied last,
// by escalateProactive: a proactive intent (one nobody asked for) is raised from auto to
// approval, so it reaches the owner as a card. Forbidden stays forbidden; a tier is never lowered.

export type IntentKind = Intent["kind"]
export type Tier = ConnectorTier
export type ConfigTier = "auto" | "approval"
export type PermissionTable = {
  version: number
  tiers: Partial<Record<IntentKind, ConfigTier>>
}

/** An event's current attendees, or `ok: false` when they cannot be read. */
export type AttendeeRead =
  { ok: true; attendees: readonly string[] } | { ok: false; notFound?: boolean }

/** Reads the stored attendees of an event from the calendar connector's record (#21). */
export type StoredAttendees = (eventUid: string) => AttendeeRead

export type StoredAttendeeSource = {
  get(eventUid: string):
    | {
        event?: Record<string, unknown>
        attendees?: readonly string[]
        guests?: readonly string[]
      }
    | undefined
}

/**
 * Creates a StoredAttendees lookup function for Gate's PolicyOptions backed by
 * the calendar connector's record / tracker (#21, #290).
 * Returns `{ ok: false }` for an unknown eventUid or a failed read.
 */
export function createStoredAttendeesReader(
  source: StoredAttendeeSource
): StoredAttendees {
  return (eventUid: string): AttendeeRead => {
    try {
      const found = source.get(eventUid)
      if (found === undefined) {
        return { ok: false }
      }
      if (Array.isArray(found.attendees)) {
        return {
          ok: true,
          attendees: found.attendees.filter(
            (a): a is string => typeof a === "string"
          ),
        }
      }
      if (found.event !== undefined && typeof found.event === "object") {
        if (Array.isArray(found.event["attendees"])) {
          return {
            ok: true,
            attendees: found.event["attendees"]
              .map((a) =>
                typeof a === "string"
                  ? a
                  : typeof a === "object" && a !== null && "address" in a
                    ? String((a as { address: unknown }).address)
                    : ""
              )
              .filter((a) => a !== ""),
          }
        }
        if (Array.isArray(found.event["guests"])) {
          return {
            ok: true,
            attendees: found.event["guests"].filter(
              (g): g is string => typeof g === "string"
            ),
          }
        }
      }
      if (Array.isArray(found.guests)) {
        return {
          ok: true,
          attendees: found.guests.filter(
            (g): g is string => typeof g === "string"
          ),
        }
      }
      // A found record with no attendee field: unknown, not "no guests".
      return { ok: false }
    } catch {
      return { ok: false }
    }
  }
}

export type HasWriter = (kind: string, connector: string) => boolean

export type PolicyOptions = {
  /** The gate's data dir; the overlay is `permissions.json` in it. */
  dataDir: string
  /** The owner's own addresses; any other calendar guest forces approval. */
  ownerAddresses: readonly string[]
  /** Allowed-folder ids a file intent's `root` may name. */
  allowedRoots: readonly string[]
  /** When set, owner addresses and allowed roots are loaded from this gate-owned JSON file. */
  ownerConfigPath?: string
  /** The calendar's stored attendees; without it every calendar edit and delete needs approval. */
  storedAttendees?: StoredAttendees
  /**
   * Whether the gate registered a writer for a connector's kind. A kind without one is forbidden,
   * so the owner is never asked to sign what cannot run (#1409). Absent: every kind has one.
   */
  hasWriter?: HasWriter
  /** The shipped default table; tests point this at a fixture. */
  shippedPath?: string | URL
  /** The shipped sensitivity config; tests point this at a fixture. */
  sensitivityShippedPath?: string | URL
}

export type Policy = {
  shipped: PermissionTable
  overlay: PermissionTable | undefined
  ownerAddresses: readonly string[]
  allowedRoots: readonly string[]
  ownerConfigHash?: string
  storedAttendees: StoredAttendees | undefined
  hasWriter?: HasWriter
  sensitivity: SensitivityConfig
}

export type ForbiddenReason =
  | "unknown_kind"
  | "no_operation"
  | "ambiguous_operation"
  | "manifest_forbidden"
  | "root_not_allowed"
  | "connector_disabled"
  | "no_writer"
  | "event_not_found"
  | MessagesSendRefusalCode

export type TierDecision =
  { tier: ConfigTier } | { tier: "forbidden"; reason: ForbiddenReason }

export const SHIPPED_DEFAULT_PATH = new URL(
  "../../config/permissions.default.json",
  import.meta.url
)
export const OVERLAY_FILE = "permissions.json"
export const OWNER_CONFIG_FILE = "owner-config.json"

const KINDS: ReadonlySet<string> = new Set(INTENT_KINDS)

function isIntentKind(kind: string): kind is IntentKind {
  return KINDS.has(kind)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim() !== "")
  )
}

function forbidden(reason: ForbiddenReason): TierDecision {
  return { tier: "forbidden", reason }
}

type OperationLookup =
  | { status: "ok"; operation: ConnectorOperation; connector: string }
  | { status: "none" | "ambiguous" | "disabled" }

function lookupOperation(
  db: DatabaseSync,
  kind: string,
  connector?: string
): OperationLookup {
  const bindings = intentBindings(db, kind).filter(
    (binding) => connector === undefined || binding.connector === connector
  )
  const [binding, ...others] = bindings
  if (binding === undefined)
    return {
      status:
        connector === undefined
          ? hasDisabledIntentBinding(db, kind)
            ? "disabled"
            : "none"
          : getConnectorState(db, connector)?.enabled === false &&
              getConnectorState(db, connector)?.manifest.operations.some(
                (op) => op.intentKind === kind
              )
            ? "disabled"
            : "none",
    }
  // Two connectors claiming one kind leave the target unclear: refuse rather than guess.
  if (others.length > 0) return { status: "ambiguous" }
  const operation = pinnedOperation(db, binding.connector, binding.operation)
  return operation === undefined
    ? { status: "disabled" }
    : { status: "ok", operation, connector: binding.connector }
}

/**
 * The only kinds the owner's `auto` approval mode for a remote assistant tool applies to (ADR
 * 0019). Listed here so that a mistake in the tool catalogue cannot widen the mode.
 */
export const ASSISTANT_AUTO_KINDS: ReadonlySet<IntentKind> =
  new Set<IntentKind>([
    "things.add_todo",
    "things.update_todo",
    "things.schedule_todo",
    "things.complete_todo",
    "things.cancel_todo",
    "things.add_project",
  ])

/** Why `auto` mode does not cover a proposal. */
export type AssistantAutoHold = "owner_rule" | "replaces_text" | "sensitive"

/** Every free text field of a Things proposal, tags and checklist items among them. */
function thingsTexts(intent: Intent): string[] {
  if (!("args" in intent)) return []
  const args: Record<string, unknown> = { ...intent.args }
  const { title, notes, tags, checklist } = args
  return [title, notes, tags, checklist]
    .flat()
    .filter((value): value is string => typeof value === "string")
}

/**
 * What keeps a proposal waiting even though the owner let its tool run without asking: their
 * signed permissions set the kind to approval; an update replaces the title, notes or tags,
 * whose old value only an undo holds, and only while the to-do is unchanged; or its text is
 * sensitive.
 */
export function assistantAutoHold(
  policy: Policy,
  intent: Intent
): AssistantAutoHold | undefined {
  if (policy.overlay?.tiers[intent.kind] === "approval") return "owner_rule"
  if (
    intent.kind === "things.update_todo" &&
    (intent.args.title !== undefined ||
      intent.args.notes !== undefined ||
      intent.args.tags !== undefined)
  )
    return "replaces_text"
  if (
    ("sensitivity" in intent && intent.sensitivity === "sensitive") ||
    thingsTexts(intent).some((text) =>
      isDeterministicSensitive(text, policy.sensitivity)
    )
  )
    return "sensitive"
  return undefined
}

/**
 * The tier of a kind before any payload rule. `assistantAuto` is the owner's `auto` approval
 * mode: it raises a listed kind's configured approval to auto, unless the signed overlay names
 * a tier for the kind. Every floor below still applies to the result.
 */
export function kindTier(
  db: DatabaseSync,
  policy: Policy,
  kind: string,
  connector?: string,
  assistantAuto = false
): TierDecision {
  if (!isIntentKind(kind)) return forbidden("unknown_kind")
  if (kind === "confirm.field") {
    // Internal effect only: never auto, needs no connector.
    return { tier: "approval" }
  }
  const lookup = lookupOperation(db, kind, connector)
  switch (lookup.status) {
    case "none":
      return forbidden("no_operation")
    case "ambiguous":
      return forbidden("ambiguous_operation")
    case "disabled":
      return forbidden("connector_disabled")
    case "ok":
      break
  }
  const { operation } = lookup
  // resolveTier (#10) lets config override the manifest default; a manifest forbidden is final.
  if (operation.defaultTier === "forbidden") {
    return forbidden("manifest_forbidden")
  }
  if (policy.hasWriter?.(kind, lookup.connector) === false)
    return forbidden("no_writer")
  // Trash restoration is a separate externally visible write, so it always needs fresh approval.
  if (kind === "email.untrash") return { tier: "approval" }
  const configured: ConfigTier =
    policy.overlay?.tiers[kind] ??
    (assistantAuto && ASSISTANT_AUTO_KINDS.has(kind)
      ? "auto"
      : (policy.shipped.tiers[kind] ?? operation.defaultTier))
  // Apple writes always require a signature; neither local tier configuration nor an overlay can lower this floor.
  if (kind.startsWith("apple.")) return { tier: "approval" }
  // Moving a file to Trash always needs approval; a forbidden manifest was refused above.
  if (kind === "file.delete") return { tier: "approval" }
  // A sent message cannot be recalled, so it is signed every time (ADR 0017, decision 9).
  if (kind === "messages.send") return { tier: "approval" }
  if (configured === "auto" && operation.reversibility !== "reversible") {
    return { tier: "approval" }
  }
  return { tier: configured }
}

function normalizeAddress(address: string): string {
  return address.trim().toLowerCase()
}

function hasOtherGuest(
  guests: readonly string[] | undefined,
  owner: readonly string[]
): boolean {
  const own = new Set(owner.map(normalizeAddress))
  return (guests ?? []).some((guest) => !own.has(normalizeAddress(guest)))
}

/** Approval when the event's stored or proposed guests include anyone but the owner; forbidden if unknown. */
function changesEventWithGuests(
  policy: Policy,
  eventUid: string,
  proposed: readonly string[] | undefined,
  decision: TierDecision
): TierDecision {
  if (policy.storedAttendees === undefined) return { tier: "approval" }
  let read: AttendeeRead
  try {
    read = policy.storedAttendees(eventUid)
  } catch {
    return { tier: "approval" }
  }
  if (!read.ok) {
    if (read.notFound) return forbidden("event_not_found")
    return { tier: "approval" }
  }
  return hasOtherGuest(
    [...read.attendees, ...(proposed ?? [])],
    policy.ownerAddresses
  )
    ? { tier: "approval" }
    : decision
}

/** Whether `guid` is on the verified, owner-signed Messages allowlist; false when it is not or cannot be verified. */
function onMessagesAllowlist(db: DatabaseSync, guid: string): boolean {
  try {
    return approvedMessagesAllowlist(db).conversations.includes(guid)
  } catch {
    return false
  }
}

/** The tier of one validated intent: the kind's tier, then the payload rules in code. */
export function intentTier(
  db: DatabaseSync,
  policy: Policy,
  intent: Intent,
  options: { assistantAuto?: boolean } = {}
): TierDecision {
  const assistantAuto =
    options.assistantAuto === true && ASSISTANT_AUTO_KINDS.has(intent.kind)
  const decision = kindTier(
    db,
    policy,
    intent.kind,
    "connector" in intent ? intent.connector : undefined,
    assistantAuto
  )
  if (decision.tier === "forbidden") return decision
  let guarded: TierDecision = decision
  switch (intent.kind) {
    case "file.create":
    case "file.rename":
    case "file.move":
    case "file.delete":
      if (approvedFileRoot(db, intent.args.root) === undefined) {
        return forbidden("root_not_allowed")
      }
      break
    case "messages.send":
      // The conversation must be on the owner-signed allowlist. An unverified list is as good as
      // none: the send is refused, never allowed on a list the gate cannot trust.
      if (!onMessagesAllowlist(db, intent.args.conversation))
        return forbidden("conversation_not_allowed")
      break
    case "calendar.create":
      if (hasOtherGuest(intent.args.guests, policy.ownerAddresses)) {
        guarded = { tier: "approval" }
      }
      break
    case "calendar.edit":
      guarded = changesEventWithGuests(
        policy,
        intent.args.eventUid,
        intent.args.guests,
        decision
      )
      if (guarded.tier === "forbidden") return guarded
      break
    case "calendar.delete":
      guarded = changesEventWithGuests(
        policy,
        intent.args.eventUid,
        undefined,
        decision
      )
      if (guarded.tier === "forbidden") return guarded
      break
    default:
      break
  }
  // Sensitivity guard: auto-tier write kinds carrying free text (first: things.add_todo,
  // or any auto write with free text). It can only raise auto to approval, never lower a tier.
  if (
    guarded.tier === "auto" &&
    isIntentSensitive(intent, policy.sensitivity)
  ) {
    return { tier: "approval" }
  }
  if (
    guarded.tier === "auto" &&
    assistantAuto &&
    assistantAutoHold(policy, intent) !== undefined
  ) {
    return { tier: "approval" }
  }
  return guarded
}

/**
 * Raises `auto` to `approval` for a proactive intent. The owner asked for a reactive intent, so
 * auto is acceptable there; nobody asked for a proactive one, so it must be approved first.
 * `forbidden` and `approval` pass through unchanged.
 */
export function escalateProactive(
  decision: TierDecision,
  origin: string
): TierDecision {
  return origin === "proactive" && decision.tier === "auto"
    ? { tier: "approval" }
    : decision
}

/** An intent proposed from injection-flagged material is raised from auto to approval; a tier is never lowered. */
export function escalateInjected(
  decision: TierDecision,
  injected: boolean
): TierDecision {
  return injected && decision.tier === "auto" ? { tier: "approval" } : decision
}

/**
 * An intent proposed from outside the Mac, through the remote assistant connector (#1186, ADR
 * 0018), is raised from auto to approval: nothing a remote client proposes runs without the
 * owner's signed approval. A tier is never lowered.
 */
export function escalateRemote(
  decision: TierDecision,
  remote: boolean
): TierDecision {
  return remote && decision.tier === "auto" ? { tier: "approval" } : decision
}

type TableResult =
  { ok: true; table: PermissionTable } | { ok: false; errors: string[] }

/**
 * Validates a permission table. With `db`, an `auto` entry also needs an operation the pinned
 * manifest marks reversible (the overlay guard); the shipped default is checked without it.
 */
function parseTable(
  value: unknown,
  source: string,
  db?: DatabaseSync
): TableResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      errors: [`${source}: expected an object with version and tiers`],
    }
  }
  const errors: string[] = []
  for (const key of Object.keys(value)) {
    if (key !== "version" && key !== "tiers") {
      errors.push(`${source}: unknown key ${JSON.stringify(key)}`)
    }
  }
  const { version, tiers } = value
  const validVersion =
    typeof version === "number" && Number.isInteger(version) && version >= 1
  if (!validVersion) {
    errors.push(`${source}: version must be a positive integer`)
  }
  if (!isRecord(tiers)) {
    errors.push(`${source}: tiers must be an object`)
    return { ok: false, errors }
  }
  const table: Partial<Record<IntentKind, ConfigTier>> = {}
  for (const [kind, tier] of Object.entries(tiers)) {
    const name = JSON.stringify(kind)
    if (!isIntentKind(kind)) {
      errors.push(`${source}: ${name}: unknown intent kind`)
    } else if (tier !== "auto" && tier !== "approval") {
      errors.push(
        `${source}: ${name}: tier must be "auto" or "approval" (forbidden is not configurable)`
      )
    } else if (tier === "auto" && db !== undefined && !reversible(db, kind)) {
      errors.push(
        `${source}: ${name}: auto needs an operation the pinned manifest marks reversible`
      )
    } else {
      table[kind] = tier
    }
  }
  if (errors.length > 0 || typeof version !== "number") {
    return { ok: false, errors }
  }
  return { ok: true, table: { version, tiers: table } }
}

function reversible(db: DatabaseSync, kind: IntentKind): boolean {
  const lookup = lookupOperation(db, kind)
  return (
    lookup.status === "ok" && lookup.operation.reversibility === "reversible"
  )
}

function readShipped(path: string | URL): PermissionTable {
  const result = parseTable(
    JSON.parse(readFileSync(path, "utf8")),
    "permissions.default.json"
  )
  if (!result.ok) {
    throw new Error(
      `invalid shipped permission table: ${result.errors.join("; ")}`
    )
  }
  return result.table
}

type OverlayRead =
  | { status: "absent" }
  | { status: "ok"; table: PermissionTable }
  | { status: "rejected"; errors: string[]; fileHash: string }

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

/** Why the overlay file may not be trusted, or undefined when it may. */
export function ownershipError(
  mode: number,
  uid: number,
  platform = process.platform,
  gateUid: number | null = process.getuid?.() ?? null
): string | undefined {
  // Windows has no POSIX owner or mode bits; there the data dir's ACL is the control.
  if (platform === "win32") return undefined
  if ((mode & 0o022) !== 0) {
    return `${OVERLAY_FILE}: writable by group or others; only the gate user may write it`
  }
  if (gateUid !== null && uid !== gateUid) {
    return `${OVERLAY_FILE}: not owned by the gate user`
  }
  return undefined
}

export function ownerConfigOwnershipError(
  mode: number,
  uid: number,
  platform = process.platform,
  gateUid: number | null = process.getuid?.() ?? null
): string | undefined {
  if (platform === "win32") return undefined
  if ((mode & 0o077) !== 0) {
    return "owner-config.json: accessible by group or others; only the gate user may access it"
  }
  return gateUid !== null && uid !== gateUid
    ? "owner-config.json: not owned by the gate user"
    : undefined
}

type OwnerConfigRead =
  | { ok: true; config: GateOwnerConfiguration; hash: string }
  | { ok: false; error: string; hash: string }

function readOwnerConfig(path: string): OwnerConfigRead {
  let fd: number
  try {
    fd = openSync(
      path,
      process.platform === "win32"
        ? "r"
        : constants.O_RDONLY | constants.O_NOFOLLOW
    )
  } catch {
    return {
      ok: false,
      error: "owner-config.json: unavailable",
      hash: payloadHash(null),
    }
  }
  let raw: Buffer
  let ownership: string | undefined
  try {
    const stat = fstatSync(fd)
    ownership = stat.isFile()
      ? ownerConfigOwnershipError(stat.mode, stat.uid)
      : "owner-config.json: not a regular file"
    raw = readFileSync(fd)
  } finally {
    closeSync(fd)
  }
  const hash = createHash("sha256").update(raw).digest("hex")
  if (ownership !== undefined) return { ok: false, error: ownership, hash }
  let value: unknown
  try {
    value = JSON.parse(raw.toString("utf8"))
  } catch {
    return { ok: false, error: "owner-config.json: not valid JSON", hash }
  }
  const validation = validateGateOwnerConfiguration(value)
  if (
    !validation.ok ||
    !isRecord(value) ||
    !isStringArray(value.ownerAddresses) ||
    !isStringArray(value.allowedRoots)
  ) {
    return {
      ok: false,
      error:
        "owner-config.json: expected version 1 and non-empty string arrays",
      hash,
    }
  }
  return { ok: true, config: validation.value, hash }
}

function readOverlay(db: DatabaseSync, path: string): OverlayRead {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (isMissingFile(error)) return { status: "absent" }
    throw error
  }
  let raw: Buffer
  let ownership: string | undefined
  try {
    const stat = fstatSync(fd)
    ownership = ownershipError(stat.mode, stat.uid)
    raw = readFileSync(fd)
  } finally {
    closeSync(fd)
  }
  const fileHash = createHash("sha256").update(raw).digest("hex")
  if (ownership !== undefined) {
    return { status: "rejected", errors: [ownership], fileHash }
  }
  let value: unknown
  try {
    value = JSON.parse(raw.toString("utf8"))
  } catch {
    return {
      status: "rejected",
      errors: [`${OVERLAY_FILE}: not valid JSON`],
      fileHash,
    }
  }
  const result = parseTable(value, OVERLAY_FILE, db)
  return result.ok
    ? { status: "ok", table: result.table }
    : { status: "rejected", errors: result.errors, fileHash }
}

function configHash(
  shipped: PermissionTable,
  overlay: PermissionTable | undefined
): string {
  return payloadHash({ shipped, overlay: overlay ?? null })
}

function approvedOverlay(db: DatabaseSync): PermissionTable | undefined {
  return withControlView(db, (view) => approvedOverlayIn(db, view))
}

function approvedOverlayIn(
  db: DatabaseSync,
  view: ControlView | undefined
): PermissionTable | undefined {
  const row = db
    .prepare(
      "SELECT payload_json, payload_hash, approval_id FROM approved_policy WHERE singleton = 1"
    )
    .get()
  if (row === undefined) {
    // Deleting the active pointer must not roll back a previously approved policy.
    if (
      db
        .prepare(
          "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = 'permissions' AND used_at IS NOT NULL LIMIT 1"
        )
        .get() !== undefined
    )
      throw new Error("approved policy is missing")
    return undefined
  }
  // The signed approval must be one the protected checkpoint retains; a row the database alone
  // vouches for is not authority.
  if (view !== undefined && !view.approvalAnchored(String(row["approval_id"])))
    throw new Error("approved policy is not anchored")
  const parsed: unknown = JSON.parse(String(row["payload_json"]))
  const result = parseTable(parsed, "approved policy")
  if (!result.ok) throw new Error("invalid approved policy")
  const hash = payloadHash(result.table)
  if (
    canonicalize(result.table) !== row["payload_json"] ||
    hash !== row["payload_hash"] ||
    !approvedControlValue(
      db,
      String(row["approval_id"]),
      "policy.set",
      "permissions",
      hash,
      "policy.changed",
      (approvalRefHash) => payloadHash({ policyHash: hash, approvalRefHash })
    )
  )
    throw new Error("approved policy does not match its signed approval")
  // The latest accepted policy is authoritative: an old signed row is not a rollback token.
  const latest = db
    .prepare(
      "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = 'permissions' AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
    )
    .get()
  if (latest?.["id"] !== row["approval_id"])
    throw new Error("approved policy is stale")
  return result.table
}

function validatedChange(db: DatabaseSync, value: unknown): PermissionTable {
  const result = parseTable(value, OVERLAY_FILE, db)
  if (!result.ok)
    throw new Error(`invalid policy change: ${result.errors.join("; ")}`)
  return result.table
}

/** Prepares a proposed override; preparation never changes effective permissions. */
export function preparePolicyChange(
  db: DatabaseSync,
  value: unknown
): PreparedControlApproval {
  return prepareControlApproval(
    db,
    "policy.set",
    "permissions",
    validatedChange(db, value)
  )
}

/** Applies the exact signed table; an empty tiers object is the signed reset operation. */
export function setPolicyOverrides(
  db: DatabaseSync,
  value: unknown,
  actor: string,
  authorization?: ControlAuthorization
): PermissionTable {
  const table = validatedChange(db, value)
  const hash = payloadHash(table)
  return withControlApproval(
    db,
    "policy.set",
    "permissions",
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_policy (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(table), hash, approvalId)
      const audit = append(db, {
        actor,
        action: "policy.changed",
        target: "permissions",
        detailHash: payloadHash({ policyHash: hash, approvalRefHash }),
      })
      return { result: table, auditSeq: audit.seq }
    }
  )
}

/** Loads only approved DB overrides. The owner-only file is a proposal, never authorization. */
export function loadPolicy(
  db: DatabaseSync,
  options: PolicyOptions,
  previous?: Policy
): { policy: Policy; errors: string[] } {
  const shipped = readShipped(options.shippedPath ?? SHIPPED_DEFAULT_PATH)
  const overlay = approvedOverlay(db)
  let ownerAddresses =
    options.ownerConfigPath === undefined ? options.ownerAddresses : []
  let allowedRoots =
    options.ownerConfigPath === undefined ? options.allowedRoots : []
  let ownerConfigHash: string | undefined
  const path = join(options.dataDir, OVERLAY_FILE)
  const read = readOverlay(db, path)
  const errors =
    read.status === "rejected"
      ? read.errors
      : read.status === "ok" &&
          payloadHash(read.table) !== payloadHash(overlay ?? null)
        ? [`${OVERLAY_FILE}: a changed proposal requires a signed approval`]
        : []
  if (errors.length > 0) {
    const fileHash =
      read.status === "rejected"
        ? read.fileHash
        : payloadHash(read.status === "ok" ? read.table : null)
    append(db, {
      actor: "system",
      action: "policy.rejected",
      target: path,
      detailHash: payloadHash({ file_hash: fileHash, errors }),
    })
  }
  if (options.ownerConfigPath !== undefined) {
    const result = readOwnerConfig(options.ownerConfigPath)
    const beforeHash = previous?.ownerConfigHash ?? payloadHash(null)
    const afterHash = result.ok ? result.hash : beforeHash
    if (!result.ok) {
      errors.push(result.error)
      append(db, {
        actor: "system",
        action: "owner_config.rejected",
        target: options.ownerConfigPath,
        detailHash: payloadHash({
          file_hash: result.hash,
          error: result.error,
        }),
      })
    } else if (previous === undefined || beforeHash !== afterHash) {
      ownerAddresses = result.config.ownerAddresses
      allowedRoots = result.config.allowedRoots
      ownerConfigHash = result.hash
      append(db, {
        actor: "system",
        action:
          previous === undefined
            ? "owner_config.loaded"
            : "owner_config.reloaded",
        target: options.ownerConfigPath,
        detailHash: payloadHash({
          before_hash: beforeHash,
          after_hash: afterHash,
        }),
      })
    } else if (previous !== undefined) {
      ownerAddresses = previous.ownerAddresses
      allowedRoots = previous.allowedRoots
      ownerConfigHash = previous.ownerConfigHash
    }
  }
  const shippedSensitivity = readShippedSensitivity(
    options.sensitivityShippedPath ?? SENSITIVITY_DEFAULT_PATH
  )
  const approvedSensitivityOver = approvedSensitivityOverlay(db)
  const sensitivityPath = join(options.dataDir, SENSITIVITY_OVERLAY_FILE)
  const sensitivityRead = readSensitivityOverlayFile(sensitivityPath)
  if (sensitivityRead.status === "rejected") {
    errors.push(...sensitivityRead.errors)
    append(db, {
      actor: "system",
      action: "policy.sensitivity.rejected",
      target: sensitivityPath,
      detailHash: payloadHash({
        file_hash: sensitivityRead.fileHash,
        errors: sensitivityRead.errors,
      }),
    })
  } else if (
    sensitivityRead.status === "ok" &&
    payloadHash(sensitivityRead.overlay) !==
      payloadHash(approvedSensitivityOver ?? null)
  ) {
    errors.push(
      `${SENSITIVITY_OVERLAY_FILE}: a changed proposal requires a signed approval`
    )
    append(db, {
      actor: "system",
      action: "policy.sensitivity.rejected",
      target: sensitivityPath,
      detailHash: payloadHash({
        file_hash: payloadHash(sensitivityRead.overlay),
        errors: [
          `${SENSITIVITY_OVERLAY_FILE}: a changed proposal requires a signed approval`,
        ],
      }),
    })
  }
  const sensitivity = mergeSensitivity(
    shippedSensitivity,
    approvedSensitivityOver
  )
  const policy: Policy = {
    shipped,
    overlay,
    ownerAddresses: [...ownerAddresses],
    allowedRoots: [...allowedRoots],
    ...(ownerConfigHash === undefined ? {} : { ownerConfigHash }),
    storedAttendees: options.storedAttendees,
    ...(options.hasWriter === undefined
      ? {}
      : { hasWriter: options.hasWriter }),
    sensitivity,
  }
  if (previous === undefined)
    append(db, {
      actor: "system",
      action: "policy.loaded",
      target: path,
      detailHash: payloadHash({ after_hash: configHash(shipped, overlay) }),
    })
  return {
    policy:
      errors.length > 0 &&
      previous !== undefined &&
      payloadHash(previous.overlay ?? null) === payloadHash(overlay ?? null)
        ? previous
        : policy,
    errors,
  }
}

export {
  SENSITIVITY_DEFAULT_PATH,
  SENSITIVITY_OVERLAY_FILE,
  prepareSensitivityChange,
  setSensitivityOverrides,
}
export type { SensitivityConfig, SensitivityOverlay }

/**
 * The kind-level tier table: shipped default, signed override and effective tier per intent kind.
 * Content-free, so the data plane serves it to the settings toolkit too (ADR 0015).
 */
export function permissionTiers(
  db: DatabaseSync,
  policy: Policy
): GatePermissionList {
  const tiers: GatePermissionList["tiers"] = INTENT_KINDS.map((kind) => {
    const decision = kindTier(db, policy, kind)
    const override = policy.overlay?.tiers[kind]
    const configured = {
      kind,
      default: policy.shipped.tiers[kind] ?? null,
      ...(override === undefined ? {} : { override }),
    }
    return decision.tier === "forbidden"
      ? { ...configured, tier: decision.tier, reason: decision.reason }
      : { ...configured, tier: decision.tier }
  })
  return {
    tiers,
    forbiddenKinds: tiers
      .filter((entry) => entry.tier === "forbidden")
      .map((entry) => entry.kind),
  }
}
