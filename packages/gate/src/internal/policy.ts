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
import {
  INTENT_KINDS,
  KIND_ACCESS,
  validateGateOwnerConfiguration,
} from "@eido/schemas"
import type {
  AccessAct,
  ConnectorOperation,
  ConnectorTier,
  GateOwnerConfiguration,
  GatePermissionList,
  Intent,
} from "@eido/schemas"
import { accessLayers } from "./access/layers"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { approvedFileRoot } from "./files/file-roots"
import { approvedMessagesAllowlist } from "./messages/allowlist"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import {
  hasDisabledIntentBinding,
  getConnectorState,
  intentBindings,
  pinnedOperation,
} from "./connectors"
import {
  decideItem,
  decideRecipient,
  decideStep,
  EIDO,
  unaskedKind,
} from "./decisions/places"
import { stepRules } from "./decisions/step-rules"
import {
  SENSITIVITY_DEFAULT_PATH,
  SENSITIVITY_OVERLAY_FILE,
  approvedSensitivityOverlay,
  mergeSensitivity,
  readSensitivityOverlayFile,
  readShippedSensitivity,
  prepareSensitivityChange,
  setSensitivityOverrides,
} from "./sensitivity"
import type { SensitivityConfig, SensitivityOverlay } from "./sensitivity"

// What eido may do with one step before anyone is asked. The owner's access rules say what a party
// may do (ADR 0023, `decisions/places.ts`), and KIND_ACCESS in @eido/schemas says which kinds may
// ever run without asking. Guards in code that no rule can lift: running unasked needs an
// operation the pinned manifest marks reversible, a kind with no pinned operation is forbidden,
// guests other than the owner force approval, and a file root outside the allowed list is
// forbidden. For an edit or a delete, the guests are the event's stored attendees together with
// the proposed ones; attendees that cannot be read force approval. Operations are read only
// through pinnedOperation, so a disabled connector exposes nothing. Origin is applied last,
// by escalateProactive: a proactive intent (one nobody asked for) is raised from auto to
// approval, so it reaches the owner as a card. Forbidden stays forbidden; a tier is never lowered.

export type IntentKind = Intent["kind"]
export type Tier = ConnectorTier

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

/** When a stored event begins, or undefined when the calendar connector's record cannot say. */
export type StoredStart = (eventUid: string) => string | undefined

/**
 * The start of each event the calendar connector keeps a record of, as it stands now. A record
 * that cannot be read gives none, and the change then lapses by its age.
 */
export function createStoredStartReader(
  source: StoredAttendeeSource
): StoredStart {
  return (eventUid) => {
    try {
      const start = source.get(eventUid)?.event?.["start"]
      return typeof start === "string" ? start : undefined
    } catch {
      return undefined
    }
  }
}

export type HasWriter = (kind: string, connector: string) => boolean

export type PolicyOptions = {
  /** The gate's data dir; the sensitivity proposal is `sensitivity.json` in it. */
  dataDir: string
  /** The owner's own addresses; any other calendar guest forces approval. */
  ownerAddresses: readonly string[]
  /** Allowed-folder ids a file intent's `root` may name. */
  allowedRoots: readonly string[]
  /** When set, owner addresses and allowed roots are loaded from this gate-owned JSON file. */
  ownerConfigPath?: string
  /** The calendar's stored attendees; without it every calendar edit and delete needs approval. */
  storedAttendees?: StoredAttendees
  /** When an event a change names begins, for a change that does not say it. */
  storedStart?: StoredStart
  /**
   * Whether the gate registered a writer for a connector's kind. A kind without one is forbidden,
   * so the owner is never asked to sign what cannot run (#1409). Absent: every kind has one.
   */
  hasWriter?: HasWriter
  /** The shipped sensitivity config; tests point this at a fixture. */
  sensitivityShippedPath?: string | URL
}

export type Policy = {
  ownerAddresses: readonly string[]
  allowedRoots: readonly string[]
  ownerConfigHash?: string
  storedAttendees: StoredAttendees | undefined
  storedStart?: StoredStart | undefined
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
  /** The owner's rules let this party only look. */
  | "closed"
  | MessagesSendRefusalCode

export type TierDecision =
  { tier: "auto" | "approval" } | { tier: "forbidden"; reason: ForbiddenReason }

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

type KindGuard =
  { ok: true; reversible: boolean } | { ok: false; reason: ForbiddenReason }

/** What the connectors allow of a kind, whatever the owner's rules say. */
function kindGuard(
  db: DatabaseSync,
  policy: Policy,
  kind: IntentKind,
  connector?: string
): KindGuard {
  // Internal effect only: it needs no connector, and nothing it does could be undone.
  if (kind === "confirm.field") return { ok: true, reversible: false }
  const refused = (reason: ForbiddenReason): KindGuard => ({
    ok: false,
    reason,
  })
  const lookup = lookupOperation(db, kind, connector)
  switch (lookup.status) {
    case "none":
      return refused("no_operation")
    case "ambiguous":
      return refused("ambiguous_operation")
    case "disabled":
      return refused("connector_disabled")
    case "ok":
      break
  }
  const { operation } = lookup
  // A manifest forbidden is final.
  if (operation.defaultTier === "forbidden")
    return refused("manifest_forbidden")
  if (policy.hasWriter?.(kind, lookup.connector) === false)
    return refused("no_writer")
  return { ok: true, reversible: operation.reversibility === "reversible" }
}

/** The tier of a kind for a party that the rules let do `act` of it. */
function tierFor(
  guard: KindGuard,
  kind: IntentKind,
  party: string,
  act: AccessAct
): TierDecision {
  if (!guard.ok) return forbidden(guard.reason)
  // Confirming what eido read in a document is the owner's own answer, not a step eido takes.
  if (kind !== "confirm.field" && act === 0) return forbidden("closed")
  return act === 2 && guard.reversible && unaskedKind(kind, party) === "runs"
    ? { tier: "auto" }
    : { tier: "approval" }
}

/** The tier of a kind before any payload rule, for one of eido's own proposals. */
export function kindTier(
  db: DatabaseSync,
  policy: Policy,
  kind: string,
  connector?: string
): TierDecision {
  if (!isIntentKind(kind)) return forbidden("unknown_kind")
  const guard = kindGuard(db, policy, kind, connector)
  if (!guard.ok) return forbidden(guard.reason)
  const { act } = decideItem(accessLayers(db), EIDO, {
    area: KIND_ACCESS[kind].area,
  })
  return tierFor(guard, kind, EIDO, act)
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
  allowed: (attendee: string) => boolean,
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
  // Someone on the event the rules let nobody act on closes it, as naming them would.
  if (!read.attendees.every(allowed)) return forbidden("closed")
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

/**
 * The tier of one validated intent a party proposed: what the owner's rules let it do with
 * everyone and everything the step touches, then the payload rules in code.
 */
export function intentTier(
  db: DatabaseSync,
  policy: Policy,
  intent: Intent,
  party: string = EIDO
): TierDecision {
  const guard = kindGuard(
    db,
    policy,
    intent.kind,
    "connector" in intent ? intent.connector : undefined
  )
  if (!guard.ok) return forbidden(guard.reason)
  const rules = stepRules(db)
  const { act } = decideStep(rules, party, intent)
  const decision = tierFor(guard, intent.kind, party, act)
  if (decision.tier === "forbidden") return decision
  const allowed = (attendee: string) =>
    decideRecipient(rules, party, "calendar", attendee).act > 0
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
        allowed,
        intent.args.eventUid,
        intent.args.guests,
        decision
      )
      if (guarded.tier === "forbidden") return guarded
      break
    case "calendar.delete":
      guarded = changesEventWithGuests(
        policy,
        allowed,
        intent.args.eventUid,
        undefined,
        decision
      )
      if (guarded.tier === "forbidden") return guarded
      break
    default:
      break
  }
  // What core marked as private is the owner's to read first, other than in their own to-dos, which
  // nobody else sees and which can be undone. It only raises auto to approval, never lowers a tier.
  return guarded.tier === "auto" &&
    intent.sensitivity === "sensitive" &&
    KIND_ACCESS[intent.kind].area !== "todos"
    ? { tier: "approval" }
    : guarded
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

/** Loads the owner's addresses, folders and signed sensitivity settings. */
export function loadPolicy(
  db: DatabaseSync,
  options: PolicyOptions,
  previous?: Policy
): { policy: Policy; errors: string[] } {
  let ownerAddresses =
    options.ownerConfigPath === undefined ? options.ownerAddresses : []
  let allowedRoots =
    options.ownerConfigPath === undefined ? options.allowedRoots : []
  let ownerConfigHash: string | undefined
  const errors: string[] = []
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
    ownerAddresses: [...ownerAddresses],
    allowedRoots: [...allowedRoots],
    ...(ownerConfigHash === undefined ? {} : { ownerConfigHash }),
    storedAttendees: options.storedAttendees,
    storedStart: options.storedStart,
    ...(options.hasWriter === undefined
      ? {}
      : { hasWriter: options.hasWriter }),
    sensitivity,
  }
  if (previous === undefined)
    append(db, {
      actor: "system",
      action: "policy.loaded",
      target: options.dataDir,
      detailHash: payloadHash({ after_hash: payloadHash(sensitivity) }),
    })
  return {
    policy: errors.length > 0 && previous !== undefined ? previous : policy,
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
 * What eido itself may do with each kind of change: as shipped, and under the owner's rules now.
 * Content-free, so the data plane serves it to the settings toolkit too (ADR 0015).
 */
export function permissionTiers(
  db: DatabaseSync,
  policy: Policy
): GatePermissionList {
  const tiers: GatePermissionList["tiers"] = INTENT_KINDS.map((kind) => {
    const decision = kindTier(db, policy, kind)
    const configured = {
      kind,
      default:
        unaskedKind(kind, EIDO) === "runs"
          ? ("auto" as const)
          : ("approval" as const),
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
