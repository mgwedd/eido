import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateAuditChainStatus,
  validateGateBackupStatus,
  validateGateFileRoots,
  validateGatePasskeyList,
  validateGatePermissionList,
  type GateAuditChainStatus,
  type GateBackupStatus,
  type GateFileRoots,
  type GatePasskeyList,
  type GatePermissionList,
} from "@eido/schemas"

export type Passkey = GatePasskeyList["passkeys"][number]
export type PermissionTier = GatePermissionList["tiers"][number]
export type PermissionList = GatePermissionList
export type ChainStatus = GateAuditChainStatus
export type BackupStatus = GateBackupStatus
export type FileRoots = GateFileRoots
export type Tier = PermissionTier["tier"]

export const PASSKEYS_URL = "/api/gate/passkeys"
export const PERMISSIONS_URL = "/api/gate/permissions"
export const BACKUP_STATUS_URL = "/api/gate/backup/status"
export const AUDIT_CHAIN_URL = "/api/gate/audit/chain"
export const FILE_ROOTS_URL = "/api/gate/file-roots"

/** One section's read: data, a gate that cannot be reached, or a failed read. */
export type SectionLoad<T> =
  | { status: "ready"; value: T }
  | { status: "offline" }
  | { status: "unauthenticated" }
  | { status: "error" }

type Validated<T> =
  { ok: true; value: T } | { ok: false; errors: readonly unknown[] }

/**
 * Reads one gate endpoint. The response is never stored on the device (`passkeys`,
 * `permissions` and `audit` are sensitive): a network failure is "offline" and carries no
 * data; any other failure is an error.
 */
export async function loadSection<T>(
  url: string,
  validate: (input: unknown) => Validated<T>,
  signal: AbortSignal
): Promise<SectionLoad<T>> {
  try {
    const response = await tracedFetch(url, { cache: "no-store", signal })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validate(await response.json())
    if (!parsed.ok) return { status: "error" }
    return { status: "ready", value: parsed.value }
  } catch (error) {
    if (!signal.aborted && error instanceof TypeError)
      return { status: "offline" }
    return { status: "error" }
  }
}

export const loadPasskeys = (signal: AbortSignal) =>
  loadSection(PASSKEYS_URL, validateGatePasskeyList, signal)
export const loadPermissions = (signal: AbortSignal) =>
  loadSection(PERMISSIONS_URL, validateGatePermissionList, signal)
export const loadBackupStatus = (signal: AbortSignal) =>
  loadSection(BACKUP_STATUS_URL, validateGateBackupStatus, signal)
export const loadAuditChain = (signal: AbortSignal) =>
  loadSection(AUDIT_CHAIN_URL, validateGateAuditChainStatus, signal)
export const loadFileRoots = (signal: AbortSignal) =>
  loadSection(FILE_ROOTS_URL, validateGateFileRoots, signal)

/** "1 allowed folder", "3 allowed folders", "No allowed folders". */
export function folderCount(count: number): string {
  if (count === 0) return "No allowed folders"
  return `${count} allowed ${count === 1 ? "folder" : "folders"}`
}

/** First eight hex characters of the credential fingerprint: enough to tell keys apart. */
export function shortFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 8)
}

export function isRevoked(passkey: Passkey): boolean {
  return passkey.revokedAt !== null
}

/**
 * Whether the phone listener would revoke this key: the gate keeps the last passkey (device keys
 * do not count, since they cannot sign in to the web app) for the Mac to revoke, and a device key
 * goes only while another key remains. The gate checks the same rule again at the mutation.
 */
export function revocable(
  passkeys: readonly Passkey[],
  target: Passkey
): boolean {
  if (isRevoked(target)) return false
  const others = passkeys.filter((p) => p !== target && !isRevoked(p))
  return target.kind === "device"
    ? others.length > 0
    : others.some((p) => p.kind !== "device")
}

/** The signed ceremony's payload for revoking this key, as the gate prepares it. */
export const revokePayload = (fingerprint: string) =>
  ({ action: "passkey.revoke", fingerprint }) as const

export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  auto: "Runs without asking",
  approval: "Needs approval",
  forbidden: "Not allowed",
}

const REASON_LABELS: Readonly<Record<string, string>> = {
  unknown_kind: "This version of Eido cannot do this.",
  no_operation: "No connected app can do this.",
  ambiguous_operation:
    "More than one connected app could do this, so Eido does not pick one.",
  manifest_forbidden: "Its connector was set up without this.",
  root_not_allowed: "The file is outside your allowed folders.",
  connector_disabled: "Its connector is off.",
  no_writer: "Its connector is not set up to do this.",
}

export function reasonLabel(reason: string | undefined): string | null {
  if (reason === undefined) return null
  return REASON_LABELS[reason] ?? reason
}

export function chainSummary(status: ChainStatus): string {
  if (status.ok)
    return status.rows === 1
      ? "Complete, 1 step"
      : `Complete, ${status.rows} steps`
  return `Broken at step ${status.brokenAtSeq}`
}

const CHAIN_REASONS: Readonly<Record<string, string>> = {
  prev_hash_mismatch: "A row does not link to the one before it.",
  seq_gap: "A sequence number is missing.",
  bad_genesis: "The first row is not a valid start.",
  head_mismatch: "The stored head does not match the log.",
}

export function chainReason(status: ChainStatus): string | null {
  if (status.ok) return null
  return CHAIN_REASONS[status.reason] ?? status.reason
}

export type AboutInfo = { version: string; buildId: string | null }

/**
 * The version baked in by next.config.ts, and the commit that runs: `runningCommit`, which the
 * stack recorded when it started this process, else the one baked in at build time. The baked one
 * can be old, since a build whose files did not change comes from turbo's cache. Null for neither.
 */
export function aboutInfo(
  env: Readonly<Record<string, string | undefined>> = {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION,
    NEXT_PUBLIC_BUILD_ID: process.env.NEXT_PUBLIC_BUILD_ID,
  },
  runningCommit?: string
): AboutInfo | null {
  const version = env["NEXT_PUBLIC_APP_VERSION"]
  if (!version) return null
  const buildId = runningCommit?.slice(0, 12) || env["NEXT_PUBLIC_BUILD_ID"]
  return { version, buildId: buildId ? buildId : null }
}
