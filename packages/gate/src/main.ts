import type { Server } from "node:http"
import { isAbsolute, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { createProtonBridge } from "./internal/bridge/bridge"
import { createProtonSorter } from "./internal/bridge/sorter"
import {
  PROTON_CALENDAR_CONNECTOR,
  PROTON_CONNECTOR,
  bridgeConfig,
} from "./internal/bridge/config"
import type { BridgeConfig } from "./internal/bridge/config"
import { settleRestored } from "./internal/restored"
import { bridgeTransport, bridgeWriters } from "./internal/bridge/writers"
import { mailSenders } from "./internal/mail-senders"
import { createGmailSorter } from "./internal/gmail-sorter"
import {
  gmailConversation,
  gmailProbe,
  gmailSummaries,
  gmailWriteTransport,
} from "./internal/gmail-transport"
import {
  bridgeConversation,
  conversationCheck,
  messagesConversation,
} from "./internal/conversation"
import { startLapseSweep } from "./internal/lapse-sweep"
import type { LapseSweep } from "./internal/lapse-sweep"
import { startOutageWatch } from "./internal/outages"
import type { OutageWatch } from "./internal/outages"
import { bridgeProbe } from "./internal/connector-connect"
import type {
  ConnectorProbe,
  ConnectorProbes,
} from "./internal/connector-connect"
import { egressProbe, startEgressProxy } from "./internal/egress"
import { GMAIL_CONNECTOR, GMAIL_WRITERS } from "./internal/gmail-writers"
import { THINGS_CONNECTOR } from "./internal/things/things-routes"
import { APPLE_CONNECTOR } from "./internal/apple/apple-routes"
import { createAppleRunner } from "./internal/apple/runner"
import type { AppleHelperConfig } from "./internal/apple/runner"
import { eventKitAgentConfig } from "./internal/apple/helper-agent-config"
import type { EventKitAgentConfig } from "./internal/apple/helper-agent-config"
import {
  appleProbe,
  createAppleReads,
  watchReminders,
} from "./internal/apple/apple-adapter"
import {
  APPLE_WRITERS,
  createAppleTransport,
} from "./internal/apple/apple-writers"
import { thingsProbe } from "./internal/things/things-adapter"
import { thingsRunner } from "./internal/things/runner"
import { oneListAtATime } from "./internal/things/list-turns"
import { watchThings } from "./internal/things/things-settled"
import { createSessionBridge } from "./internal/session-bridge/client"
import { sessionBridgeConfig } from "./internal/session-bridge/config"
import { messagesReaderConfig } from "./internal/messages/config"
import {
  directMessagesSender,
  runsMessagesScripts,
} from "./internal/messages/direct-send"
import { createSendingCheck } from "./internal/messages/sending-check"
import type { MessagesReaderConfig } from "./internal/messages/config"
import { createMessagesReader } from "./internal/messages/reader-client"
import { approvedMessagesAllowlist } from "./internal/messages/allowlist"
import {
  MESSAGES_WRITER,
  createMessagesTransport,
} from "./internal/messages/send"
import { MESSAGES_CONNECTOR } from "./internal/messages/destinations"
import { messagesProbe } from "./internal/messages/routes"
import type { SessionBridgeConfig } from "./internal/session-bridge/config"
import {
  THINGS_WRITERS,
  createThingsTransport,
} from "./internal/things/things-writers"
import { configureGoogleDailyRequestLimit } from "./internal/connector-quota"
import { recheckOpenConnector } from "./internal/connector-recheck"
import { onConnectorStopped } from "./internal/connector-stopped"
import { createMailSorts } from "./internal/mail-sort/run"
import type { MailSorts } from "./internal/mail-sort/run"
import type { MailSorter } from "./internal/mail-sort/types"
import { openControlDb } from "./internal/control-db"
import { secureDatabase, secureDataDir } from "./internal/data-perms"
import { createExecutor, writerLookup } from "./internal/executor"
import type { UpstreamWriter } from "./internal/executor"
import {
  basePath,
  close,
  createGateServer,
  hostHeader,
  listen,
  listenTcp,
  loopbackHost,
} from "./internal/http"
import type { Handler, Log, LoopbackHost } from "./internal/http"
import { headroomAddress } from "./internal/inference/headroom"
import type { HeadroomAddress } from "./internal/inference/headroom"
import { createOutsideInference } from "./internal/inference/outside"
import { fileLog } from "./internal/log"
import { defaultBackupStampPath } from "./internal/backup-status"
import type { AboutSources } from "./internal/phone/about"
import { executeUnasked } from "./internal/phone/approvals"
import { manyChanges } from "./internal/phone/many-changes"
import { phoneHandler } from "./internal/phone-routes"
import {
  reconcileBridgePin,
  SIMPLEFIN_CONNECTOR,
} from "./internal/connector-secrets"
import { watchUpdateEnd } from "./internal/stack-update"
import { createSupervisorClient } from "./internal/supervisor-client"
import { readReviewedManifest } from "./internal/repin"
import {
  createPushNotifier,
  type ExecutionNotRun,
  type RoutineAlert,
} from "./internal/push-notify"
import {
  checkVapidKey,
  generateVapidPrivateKey,
  VAPID_KEY,
  vapidPublicKey,
} from "./internal/push-crypto"
import { APNS_KEY, createApnsSender, isApnsKey } from "./internal/push-apns"
import {
  errorFields,
  parseAssistantSetting,
  parseBitwardenServer,
  PASS_MANAGER_NAMES,
  PASS_MANAGERS,
  trialCommit,
  trialRequested,
} from "@eido/schemas"
import type {
  ApnsEnvironment,
  AssistantSetting,
  InferenceVendor,
  PassManager,
} from "@eido/schemas"
import { controlHandler, dataPlaneHandler } from "./internal/routes"
import { startAssistantAgent } from "./internal/assistant/agent"
import type { AssistantAgent } from "./internal/assistant/agent"
import { ASSISTANT_TOKEN_KEY, lastToolCall } from "./internal/assistant/link"
import { accessInForce } from "./internal/access/in-force"
import { accessState } from "./internal/access/layers"
import { createAssistantServer } from "./internal/assistant/mcp"
import { offeredTools } from "./internal/assistant/tools"
import { REMOTE_ASSISTANT } from "./internal/decisions/places"
import { createAssistantWork } from "./internal/assistant/work"
import type { AssistantWork } from "./internal/assistant/work"
import { createCoreFacts } from "./internal/health/core-facts"
import { healthFacts } from "./internal/health/facts"
import { checkedChain, createSeen } from "./internal/health/seen"
import { createStored } from "./internal/health/stored"
import type { Clock } from "./internal/sessions"
import {
  policyPending,
  resumeGate,
  runningGate,
  startGate,
  stopGate,
} from "./internal/runtime"
import {
  OWNER_CONFIG_FILE,
  createStoredAttendeesReader,
  createStoredStartReader,
} from "./internal/policy"
import type { PolicyOptions, StoredAttendees } from "./internal/policy"
import { serveTrial, tryGate } from "./internal/trial"
import {
  globalCalendarTracker,
  type CalendarTracker,
} from "./internal/bridge/calendar"
import { fileHelper } from "./internal/files/file-helper"
import type { FileHelperConfig } from "./internal/files/file-helper"
import { createFileReads } from "./internal/files/file-reads"
import { assertFileHelperInstall } from "./internal/files/file-install"
import { installFileHelperCopy } from "./internal/files/file-helper-copy"
import {
  installPassCommand,
  PASS_DIRS,
  passCommandsConfig,
} from "./internal/pass/install"
import type { PassCommands } from "./internal/pass/install"
import { createBwsCli } from "./internal/pass/bws-cli"
import { createOpCli } from "./internal/pass/op-cli"
import { createPassCli } from "./internal/pass/pass-cli"
import type { PassReaders } from "./internal/pass/reader"
import type { PassCommandStates } from "./internal/pass/routes"
import { vendorKey } from "./internal/pass/vendor-keys"
import { CLEAN_DB_FILE, openCleanStore } from "./internal/clean/store"
import type { CleanStore } from "./internal/clean/store"
import { createDriveReader } from "./internal/proton-drive/reader"
import type { DriveReader } from "./internal/proton-drive/reader"
import type { FileHelperCopy } from "./internal/files/file-helper-copy"
import { openStandIns, STAND_INS_DB_FILE } from "./internal/stand-ins/store"
import type { StandIns } from "./internal/stand-ins/store"
import { devFlagFromEnv, FileVault } from "./internal/vault/file-vault"
import { reportingLocks } from "./internal/vault/vault"
import type { Vault } from "./internal/vault/vault"
import { KeychainVault } from "./internal/vault/keychain-vault"
import {
  attachControlCheckpoint,
  reportKeychainLocked,
} from "./internal/control-checkpoint"
import type {
  ControlCheckpoint,
  ControlStore,
  DenyReason,
  RetrySchedule,
} from "./internal/control-checkpoint"
import { KeychainControlStore } from "./internal/vault/keychain-checkpoint"
import {
  KeychainUnlockError,
  unlockFromStdin,
} from "./internal/vault/keychain-unlock"
import type { WebAuthnConfig } from "./internal/webauthn"
import { initializeProfileAudit } from "./internal/profile-audit"
import type { ProfileAudit } from "./internal/profile-audit"
import { GOOGLE_CALLBACK_PATH, GoogleFlows } from "./internal/google-connect"
import type { GoogleTarget } from "./internal/google-connect"

// The gate process (ADR 0003). It owns eido-control.db, and beside it only eido-stand-ins.db (ADR
// 0025) and the text cleaner's eido-clean.db, which no backup copies. It listens on two local
// sockets: the data-plane socket, the only path the data plane is given, and the control socket,
// which stays outside the data plane's configuration. When
// EIDO_GATE_PHONE_PORT is set it also listens on one loopback TCP port, the phone listener
// (#85) that `tailscale serve` forwards /api/gate to. When a read connector's OAuth client is
// configured it also runs the read egress proxy (#14, #515) on its own loopback TCP port,
// EIDO_GATE_EGRESS_PORT: core's connectors send their reads there, and the gate adds the read
// client's token, refreshing it when it has expired. Start it with
// `pnpm --filter @eido/gate start`.

export const CONTROL_DB_FILE = "eido-control.db"
/**
 * Not `eido-control.lock`, which an earlier version keeps its process number in: gone back to, that
 * version would take this file for a gate that runs.
 */
export const CONTROL_LOCK_FILE = "eido-control.held"
export const GATE_LOG_FILE = "gate.log"
const CLEAN_SWEEP_MS = 60 * 60 * 1000

// The data-plane socket is group-accessible so the data-plane user can be given it (#70); the
// control socket is the gate user's alone.
const DATA_PLANE_SOCKET_MODE = 0o660
const CONTROL_SOCKET_MODE = 0o600

export const CALENDAR_OWNER_ADDRESS_ENV = "EIDO_PROTON_CALENDAR_OWNER_ADDRESS"
export const OWNER_ADDRESS_ENV = "EIDO_OWNER_ADDRESS"

export const DRIVE_CONNECTOR = "drive"
export const DRIVE_CLIENT_ID_ENV = "EIDO_DRIVE_CLIENT_ID"
export const GMAIL_READ_CLIENT_ID_ENV = "EIDO_GMAIL_READ_CLIENT_ID"
export const GOOGLE_CLIENT_ID_ENV = "EIDO_GOOGLE_CLIENT_ID"
/**
 * The read connectors whose OAuth client the gate refreshes in the egress proxy: the variable
 * naming each client's id, and the pinned read its health probe makes.
 */
export const READ_CONNECTORS = [
  {
    connector: GMAIL_CONNECTOR,
    clientIdEnv: GMAIL_READ_CLIENT_ID_ENV,
    probeUrl: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
  },
  {
    connector: DRIVE_CONNECTOR,
    clientIdEnv: DRIVE_CLIENT_ID_ENV,
    probeUrl: "https://www.googleapis.com/drive/v3/changes/startPageToken",
  },
] as const
export { SIMPLEFIN_CONNECTOR }
export const SIMPLEFIN_ENV = "EIDO_GATE_SIMPLEFIN"
/**
 * The read connectors whose credential is an access URL in the vault (`auth: basic-url`, #51):
 * the variable that turns each on (set to 1), and the pinned read its health probe makes. The
 * probe asks for balances only, one request of the connector's daily budget.
 */
export const BASIC_URL_READ_CONNECTORS = [
  {
    connector: SIMPLEFIN_CONNECTOR,
    enableEnv: SIMPLEFIN_ENV,
    probeUrl:
      "https://beta-bridge.simplefin.org/simplefin/accounts?balances-only=1",
  },
] as const
export const EGRESS_PORT_ENV = "EIDO_GATE_EGRESS_PORT"
/** The stack supervisor's Unix socket (#659), set by the stack; unset, the admin routes answer 503. */
export const SUPERVISOR_SOCKET_ENV = "EIDO_GATE_SUPERVISOR_SOCKET"
/**
 * Where Google returns the browser after consent (#662): the gate's own callback on the web
 * app's origin, `https://<host>.ts.net:8443/api/gate/connect/google/callback`. The stack sets it.
 */
export const GOOGLE_REDIRECT_URI_ENV = "EIDO_GOOGLE_REDIRECT_URI"
/** Each Google target's client id variable, as the `connect` command names the targets. */
const GOOGLE_CLIENT_ID_ENVS = {
  gmail: "EIDO_GMAIL_CLIENT_ID",
  "gmail-read": GMAIL_READ_CLIENT_ID_ENV,
  drive: DRIVE_CLIENT_ID_ENV,
} as const satisfies Record<GoogleTarget, string>

export type EgressProxyConfig = {
  vault: VaultConfig
  /** 0 picks a free port. */
  port: number
  /** Each configured read connector's OAuth client id. */
  clientIds: Readonly<Record<string, string>>
  /** The configured basic-url read connectors. With clientIds, at least one read connector. */
  basicUrlConnectors?: readonly string[]
}

export type PhoneListenerConfig = {
  host: LoopbackHost
  /** 0 picks a free port. */
  port: number
  basePath: string
  /** Host headers answered besides the listen address itself, such as the one serve forwards. */
  allowedHosts: readonly string[]
}

export type GateConfig = {
  dataDir: string
  /** The names of the EIDO_ settings the environment set, for the startup log; never their values. */
  settingNames?: readonly string[]
  socketPath: string
  controlSocketPath: string
  webAuthn: WebAuthnConfig
  /** Absent when EIDO_GATE_PHONE_PORT is not set: the gate then has no TCP listener. */
  phone?: PhoneListenerConfig
  /** Absent when EIDO_BRIDGE_HOST is not set: the gate then serves no mail routes (#195). */
  bridge?: BridgeListenerConfig
  /**
   * The address Proton Calendar invitations go to (#946). Absent, the gate registers no calendar
   * writer: it never falls back to a placeholder address.
   */
  calendarOwnerAddress?: string
  /** Gmail compose client: refresh/access tokens and the OAuth client secret live in this vault. */
  gmail?: { vault: VaultConfig; clientId: string }
  /**
   * Gmail's and Drive's daily request budget (EIDO_GOOGLE_DAILY_REQUESTS). Absent, the Standard
   * tier's 5,000 a day applies (ADR 0014).
   */
  googleDailyRequests?: number
  /** Absent when no read connector's client id is set: the gate then runs no egress proxy. */
  egress?: EgressProxyConfig
  profileAudit?: { vault: VaultConfig; epoch: string }
  push?: {
    vault: VaultConfig
    subject: string
    windowMs: number
    nudgeThreshold: number
    nudgeWindowMs: number
    /**
     * The native app's APNs push (#1176): set only with all of `EIDO_APNS_TEAM_ID`,
     * `EIDO_APNS_KEY_ID` and `EIDO_APNS_TOPIC`. The `.p8` key is in `vault`, never in config.
     */
    apns?: {
      teamId: string
      keyId: string
      topic: string
      environment: ApnsEnvironment
    }
  }
  /** Native helper binary and its pinned SHA-256, both required for file execution. */
  fileHelper?: FileHelperConfig
  /** Optional gate-owned EventKit executable and its pinned SHA-256; no Helper code or path reaches the data plane. */
  appleHelper?: AppleHelperConfig
  /**
   * The session bridge's socket and the owner uid that must own it (#826, #892): Things,
   * EventKit and the file helper then run in the owner's session, never in the gate. Absent,
   * the gate runs them itself.
   */
  sessionBridge?: SessionBridgeConfig
  /**
   * The Eido Helper's own LaunchAgent socket (#1263, ADR 0020), read only without a session
   * bridge: the gate reaches EventKit through it and never starts the Helper itself.
   */
  eventKitAgent?: EventKitAgentConfig
  /**
   * The Messages reader's socket and the owner uid that must own it (#1147, ADR 0017). Absent
   * off macOS or with its env unset: the Messages routes answer 503 and Messages is not probed.
   */
  messagesReader?: MessagesReaderConfig
  backupStampPath?: string
  /** The stack supervisor's socket (#659); absent outside the stack, so the admin routes answer 503. */
  supervisorSocketPath?: string
  /**
   * Where the owner's own Headroom answers (ADR 0012): loopback TCP or a Unix socket, never
   * another host, or `gateConfig` throws. Absent, calls go straight to the provider.
   */
  headroom?: HeadroomAddress | undefined
  /** The owner's pinned password manager commands (ADR 0021); a manager without one is off. */
  passCommands?: PassCommands
  /** The Bitwarden server `bws` signs in to; absent for Bitwarden's own. */
  bitwardenServerUrl?: string
  /** The gate vault the web app's connector secret routes seal into (#661). */
  vault?: VaultConfig
  /**
   * The remote assistant relay the gate dials out to (#1186, ADR 0018): its loopback agent port
   * and the surfaces it may offer. Absent without EIDO_ASSISTANT_RELAY_URL; the agent token is in
   * `vault`.
   */
  assistant?: AssistantSetting
  /** Google sign-in through the gate (#662); absent without EIDO_GOOGLE_REDIRECT_URI. */
  google?: {
    redirectUri: string
    clientIds: Partial<Record<GoogleTarget, string>>
  }
  /**
   * The protected control-state checkpoint (#200, ADR 0005). Present exactly when the vault is the
   * gate user's Keychain: the checkpoint lives in that Keychain, and the lock file keeps a second
   * gate off the same checkpoint. Absent with the file dev vault, where nothing is enforced.
   */
  controlCheckpoint?: { keychainPath: string; lockPath: string }
  /**
   * Unlock the vault keychain from a passphrase on stdin before anything opens it (#821), set by
   * `EIDO_GATE_KEYCHAIN_UNLOCK=stdin`. Absent, the keychain is expected to be unlocked already.
   */
  keychainUnlock?: { path: string }
  /** The calendar connector's sent record tracker (#21, #290). */
  calendarTracker?: CalendarTracker
  /** Overrides the stored attendees reader for policy (#168, #290). */
  storedAttendees?: StoredAttendees
  /** The mailboxes an inbox can be cleared in. Defaults to Proton and Gmail, where configured. */
  sorters?: readonly MailSorter[]
}

/** `stdin`: the gate reads its keychain passphrase from stdin at start (#821). */
export const KEYCHAIN_UNLOCK_ENV = "EIDO_GATE_KEYCHAIN_UNLOCK"

export type BridgeListenerConfig = {
  config: BridgeConfig
  vault: VaultConfig
}

export type VaultConfig =
  | { kind: "keychain"; path: string }
  | { kind: "file"; path: string; devFlag: boolean }

/** The gate vault the environment selects; the `connect` command (#98) uses the same rule. */
export function vaultConfig(
  env: Readonly<Record<string, string | undefined>>
): VaultConfig | undefined {
  const keychainPath = env["EIDO_GATE_KEYCHAIN_PATH"] ?? ""
  const filePath = env["EIDO_GATE_VAULT_FILE"] ?? ""
  const devVault = devFlagFromEnv({ ...env })
  if (keychainPath !== "" && filePath !== "")
    throw new Error(
      "Set only one of EIDO_GATE_KEYCHAIN_PATH or EIDO_GATE_VAULT_FILE"
    )
  if (keychainPath !== "") {
    if (!isAbsolute(keychainPath))
      throw new Error("EIDO_GATE_KEYCHAIN_PATH must be an absolute path")
    if (devVault)
      throw new Error(
        "EIDO_DEV_VAULT=1 cannot be used with EIDO_GATE_KEYCHAIN_PATH"
      )
    return { kind: "keychain", path: keychainPath }
  }
  if (filePath !== "") {
    if (!isAbsolute(filePath))
      throw new Error("EIDO_GATE_VAULT_FILE must be an absolute path")
    if (!devVault)
      throw new Error("EIDO_GATE_VAULT_FILE requires EIDO_DEV_VAULT=1")
    return { kind: "file", path: filePath, devFlag: true }
  }
  if (devVault) throw new Error("EIDO_DEV_VAULT=1 needs EIDO_GATE_VAULT_FILE")
  return undefined
}

/**
 * Refuses a config whose vaults name a keychain other than the control checkpoint's (#919). A
 * locked vault read moves the checkpoint into keychain_locked, and only the checkpoint's own load
 * clears it; a vault on another keychain could stay locked while that load verifies, so every
 * read would deny the gate and every retry clear it again. `gateConfig` always gives every vault
 * the checkpoint's keychain, so only a hand-built config can fail here.
 */
export function assertOneKeychain(config: GateConfig): void {
  const checkpoint = config.controlCheckpoint
  if (checkpoint === undefined) return
  const vaults = [
    config.vault,
    config.profileAudit?.vault,
    config.push?.vault,
    config.bridge?.vault,
    config.gmail?.vault,
    config.egress?.vault,
  ]
  if (
    vaults.some(
      (vault) =>
        vault?.kind === "keychain" && vault.path !== checkpoint.keychainPath
    )
  )
    throw new Error(
      "every gate vault must use the control checkpoint's keychain"
    )
}

export function createVault(config: VaultConfig): Vault {
  return config.kind === "keychain"
    ? new KeychainVault({ path: config.path })
    : new FileVault({ path: config.path, devFlag: config.devFlag })
}

const REQUIRED = {
  dataDir: "EIDO_GATE_DATA_DIR",
  socketPath: "EIDO_GATE_SOCKET",
  controlSocketPath: "EIDO_GATE_CONTROL_SOCKET",
  rpId: "EIDO_WEBAUTHN_RP_ID",
  origin: "EIDO_WEBAUTHN_ORIGIN",
} as const

/** Reads the gate's configuration from its environment; throws naming every missing variable. */
export function gateConfig(
  env: Readonly<Record<string, string | undefined>>
): GateConfig {
  const missing = Object.values(REQUIRED).filter(
    (name) => (env[name] ?? "") === ""
  )
  if (missing.length > 0) {
    throw new Error(`the gate needs ${missing.join(", ")}`)
  }
  const read = (name: string) => env[name] ?? ""
  const backupOverride =
    env["EIDO_BACKUP_STAMP_FILE"] ?? env["EIDO_BACKUP_LOG_DIR"]
  const backupStampPath =
    backupOverride !== undefined && backupOverride !== ""
      ? defaultBackupStampPath(env)
      : undefined
  const supervisorSocket = read(SUPERVISOR_SOCKET_ENV)
  if (supervisorSocket !== "" && !isAbsolute(supervisorSocket)) {
    throw new Error(`${SUPERVISOR_SOCKET_ENV} must be an absolute path`)
  }
  const sessionBridge = sessionBridgeConfig(env)
  const appleHelperPath = read("EIDO_EVENTKIT_HELPER")
  const appleHelperSha256 = read("EIDO_EVENTKIT_HELPER_SHA256")
  if ((appleHelperPath === "") !== (appleHelperSha256 === ""))
    throw new Error(
      "EIDO_EVENTKIT_HELPER and EIDO_EVENTKIT_HELPER_SHA256 must be set together"
    )
  if (appleHelperSha256 !== "" && !/^[a-f0-9]{64}$/.test(appleHelperSha256))
    throw new Error(
      "EIDO_EVENTKIT_HELPER_SHA256 must be a lowercase SHA-256 pin"
    )
  if (appleHelperPath !== "" && !isAbsolute(appleHelperPath))
    throw new Error("EIDO_EVENTKIT_HELPER must be an absolute path")
  const config: GateConfig = {
    ...(appleHelperPath === ""
      ? {}
      : {
          appleHelper: { path: appleHelperPath, sha256: appleHelperSha256 },
        }),
    dataDir: read(REQUIRED.dataDir),
    socketPath: read(REQUIRED.socketPath),
    controlSocketPath: read(REQUIRED.controlSocketPath),
    webAuthn: { rpId: read(REQUIRED.rpId), origin: read(REQUIRED.origin) },
    headroom: headroomAddress(env),
    ...(backupStampPath === undefined ? {} : { backupStampPath }),
    ...(supervisorSocket === ""
      ? {}
      : { supervisorSocketPath: supervisorSocket }),
    ...sessionBridge,
    // The session bridge serves EventKit under the plane split; the agent socket is not read then.
    ...(sessionBridge.sessionBridge === undefined
      ? eventKitAgentConfig(env)
      : {}),
    ...messagesReaderConfig(env),
  }
  const port = env["EIDO_GATE_PHONE_PORT"] ?? ""
  const bridge = bridgeConfig(env)
  const calendarOwnerAddress =
    env[CALENDAR_OWNER_ADDRESS_ENV]?.trim() ||
    env[OWNER_ADDRESS_ENV]?.trim() ||
    ""
  if (
    calendarOwnerAddress !== "" &&
    !/^[^\s@]+@[^\s@]+$/.test(calendarOwnerAddress)
  )
    throw new Error(
      `${CALENDAR_OWNER_ADDRESS_ENV} (or ${OWNER_ADDRESS_ENV}) must be one email address`
    )
  const googleClientId = env[GOOGLE_CLIENT_ID_ENV] ?? ""
  const specificGmailId = env["EIDO_GMAIL_CLIENT_ID"] ?? ""
  const gmailClientId =
    specificGmailId !== "" ? specificGmailId : googleClientId
  const vault = vaultConfig(env)
  const epoch = env["EIDO_PROFILE_AUDIT_EPOCH"] ?? "1"
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(epoch))
    throw new Error(
      "EIDO_PROFILE_AUDIT_EPOCH must be 1 to 64 letters, digits, underscores or hyphens"
    )
  if (env["EIDO_PROFILE_AUDIT_EPOCH"] !== undefined && vault === undefined)
    throw new Error("EIDO_PROFILE_AUDIT_EPOCH needs a configured gate vault")
  const unlock = env[KEYCHAIN_UNLOCK_ENV] ?? ""
  if (unlock !== "" && unlock !== "stdin")
    throw new Error(`${KEYCHAIN_UNLOCK_ENV} must be stdin when set`)
  if (unlock !== "" && vault?.kind !== "keychain")
    throw new Error(`${KEYCHAIN_UNLOCK_ENV} needs EIDO_GATE_KEYCHAIN_PATH`)
  const pushSubject = env["EIDO_PUSH_VAPID_SUBJECT"] ?? ""
  const apns = apnsConfig(env, pushSubject)
  const fileHelperPath = env["EIDO_FILE_HELPER_PATH"] ?? ""
  const fileHelperSha256 = env["EIDO_FILE_HELPER_SHA256"] ?? ""
  if ((fileHelperPath === "") !== (fileHelperSha256 === ""))
    throw new Error(
      "EIDO_FILE_HELPER_PATH and EIDO_FILE_HELPER_SHA256 must be set together"
    )
  if (fileHelperSha256 !== "" && !/^[a-f0-9]{64}$/.test(fileHelperSha256))
    throw new Error("EIDO_FILE_HELPER_SHA256 must be a lowercase SHA-256 pin")
  if (fileHelperPath !== "" && !isAbsolute(fileHelperPath))
    throw new Error("EIDO_FILE_HELPER_PATH must be an absolute path")
  const passCommands = passCommandsConfig(env)
  const passManagers = PASS_MANAGER_NAMES.filter(
    (manager) => passCommands[manager] !== undefined
  )
  if (passManagers[0] !== undefined && vault === undefined)
    throw new Error(
      `${PASS_MANAGERS[passManagers[0]].pathEnv} needs a configured gate vault`
    )
  const bitwardenServer = parseBitwardenServer(env)
  const requireVault = (service: string): VaultConfig => {
    if (vault === undefined)
      throw new Error(
        `${service} needs EIDO_GATE_KEYCHAIN_PATH or EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE`
      )
    return vault
  }
  const readClientIds = Object.fromEntries(
    READ_CONNECTORS.flatMap(({ connector, clientIdEnv }) => {
      const specific = env[clientIdEnv] ?? ""
      const id = specific !== "" ? specific : googleClientId
      return id === "" ? [] : [[connector, id]]
    })
  )
  const basicUrlConnectors = BASIC_URL_READ_CONNECTORS.flatMap(
    ({ connector, enableEnv }) => {
      const value = env[enableEnv] ?? ""
      if (value !== "" && value !== "1")
        throw new Error(`${enableEnv} must be 1 or unset`)
      return value === "1" ? [connector] : []
    }
  )
  const egressPort = env[EGRESS_PORT_ENV] ?? ""
  const hasReadClient =
    Object.keys(readClientIds).length > 0 || basicUrlConnectors.length > 0
  if (egressPort !== "" && !hasReadClient)
    throw new Error(
      `${EGRESS_PORT_ENV} needs a read connector: ${[
        ...READ_CONNECTORS.map((read) => read.clientIdEnv),
        ...BASIC_URL_READ_CONNECTORS.map((read) => `${read.enableEnv}=1`),
      ].join(" or ")}`
    )
  if (hasReadClient && egressPort === "")
    throw new Error(`a read connector needs ${EGRESS_PORT_ENV}`)
  const google = googleConfig(env, config.webAuthn.origin)
  if (google !== undefined) requireVault("Google sign-in")
  const assistant = parseAssistantSetting(env)
  if (assistant !== undefined) requireVault("The assistant relay")
  const positive = (name: string, fallback: number): number => {
    const value = env[name]
    if (value === undefined || value === "") return fallback
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error(`${name} must be a positive integer`)
    return number
  }
  return {
    ...config,
    settingNames: Object.keys(env)
      .filter((name) => name.startsWith("EIDO_") && (env[name] ?? "") !== "")
      .sort(),
    ...(fileHelperPath === ""
      ? {}
      : { fileHelper: { path: fileHelperPath, sha256: fileHelperSha256 } }),
    ...(passManagers.length === 0 ? {} : { passCommands }),
    ...(bitwardenServer.url === undefined
      ? {}
      : { bitwardenServerUrl: bitwardenServer.url }),
    ...(vault === undefined ? {} : { vault, profileAudit: { vault, epoch } }),
    ...(vault?.kind === "keychain"
      ? {
          controlCheckpoint: {
            keychainPath: vault.path,
            lockPath: join(config.dataDir, CONTROL_LOCK_FILE),
          },
          ...(unlock === "" ? {} : { keychainUnlock: { path: vault.path } }),
        }
      : {}),
    ...(google === undefined ? {} : { google }),
    ...(assistant === undefined ? {} : { assistant }),
    ...(env["EIDO_GOOGLE_DAILY_REQUESTS"] === undefined ||
    env["EIDO_GOOGLE_DAILY_REQUESTS"] === ""
      ? {}
      : {
          googleDailyRequests: positive("EIDO_GOOGLE_DAILY_REQUESTS", 0),
        }),
    ...(port === "" ? {} : { phone: phoneConfig(env, port) }),
    ...(bridge === undefined ? {} : { bridge: bridgeVault(env, bridge) }),
    ...(calendarOwnerAddress === "" ? {} : { calendarOwnerAddress }),
    ...(gmailClientId === ""
      ? {}
      : {
          gmail: {
            vault: requireVault("Gmail"),
            clientId: gmailClientId,
          },
        }),
    ...(hasReadClient
      ? {
          egress: {
            vault: requireVault("The read egress proxy"),
            port: portNumber(EGRESS_PORT_ENV, egressPort),
            clientIds: readClientIds,
            ...(basicUrlConnectors.length === 0 ? {} : { basicUrlConnectors }),
          },
        }
      : {}),
    ...(pushSubject === ""
      ? {}
      : {
          push: {
            vault: requireVault("Web Push"),
            subject: pushSubject,
            windowMs: positive("EIDO_PUSH_WINDOW_MS", 60_000),
            nudgeThreshold: positive("EIDO_APPROVAL_NUDGE_THRESHOLD", 5),
            nudgeWindowMs: positive("EIDO_APPROVAL_NUDGE_WINDOW_MS", 120_000),
            ...(apns === undefined ? {} : { apns }),
          },
        }),
  }
}

/**
 * The APNs settings (#1176), or undefined when none is set. The team id, key id and topic come
 * together or not at all, native push rides the Web Push settings (so it needs the VAPID subject
 * and its vault), and the `.p8` key is never an environment value: `connect apns` seals it in the
 * vault.
 */
export function apnsConfig(
  env: Readonly<Record<string, string | undefined>>,
  pushSubject: string
): NonNullable<GateConfig["push"]>["apns"] {
  const teamId = env["EIDO_APNS_TEAM_ID"] ?? ""
  const keyId = env["EIDO_APNS_KEY_ID"] ?? ""
  const topic = env["EIDO_APNS_TOPIC"] ?? ""
  const environment = env["EIDO_APNS_ENVIRONMENT"] ?? "production"
  if (environment !== "production" && environment !== "development")
    throw new Error("EIDO_APNS_ENVIRONMENT must be production or development")
  if (teamId === "" && keyId === "" && topic === "") return undefined
  if (teamId === "" || keyId === "" || topic === "")
    throw new Error(
      "EIDO_APNS_TEAM_ID, EIDO_APNS_KEY_ID and EIDO_APNS_TOPIC must be set together"
    )
  if (!/^[A-Z0-9]{10}$/.test(teamId))
    throw new Error("EIDO_APNS_TEAM_ID must be the 10-character Apple team id")
  if (!/^[A-Z0-9]{10}$/.test(keyId))
    throw new Error("EIDO_APNS_KEY_ID must be the 10-character APNs key id")
  if (!/^[A-Za-z0-9.-]{1,155}$/.test(topic))
    throw new Error("EIDO_APNS_TOPIC must be the app's bundle id")
  if (pushSubject === "")
    throw new Error("EIDO_APNS_TEAM_ID needs EIDO_PUSH_VAPID_SUBJECT")
  return { teamId, keyId, topic, environment }
}

/** The Google sign-in settings, or undefined when no redirect URI is set. */
export function googleConfig(
  env: Readonly<Record<string, string | undefined>>,
  webOrigin: string
): GateConfig["google"] {
  const redirectUri = env[GOOGLE_REDIRECT_URI_ENV] ?? ""
  if (redirectUri === "") return undefined
  // Google sends the code to this address, so it must be the web app's own HTTPS origin.
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    throw new Error(`${GOOGLE_REDIRECT_URI_ENV} must be a URL`)
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== webOrigin ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.pathname.endsWith(GOOGLE_CALLBACK_PATH)
  )
    throw new Error(
      `${GOOGLE_REDIRECT_URI_ENV} must be an https URL on ${webOrigin} ending in ${GOOGLE_CALLBACK_PATH}`
    )
  const shared = env[GOOGLE_CLIENT_ID_ENV] ?? ""
  const clientIds = Object.fromEntries(
    Object.entries(GOOGLE_CLIENT_ID_ENVS).flatMap(([target, name]) => {
      const specific = env[name] ?? ""
      const id = specific !== "" ? specific : shared
      return id === "" ? [] : [[target, id]]
    })
  )
  return { redirectUri: url.toString(), clientIds }
}

function bridgeVault(
  env: Readonly<Record<string, string | undefined>>,
  config: BridgeConfig
): BridgeListenerConfig {
  const vault = vaultConfig(env)
  if (vault === undefined)
    throw new Error(
      "Bridge needs EIDO_GATE_KEYCHAIN_PATH or EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE"
    )
  return { config, vault }
}

function portNumber(name: string, port: string): number {
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new Error(
      `${name} must be a port number, not ${JSON.stringify(port)}`
    )
  }
  return Number(port)
}

// The production host, base path and allowed hosts wait on the serve measurements (#178).
function phoneConfig(
  env: Readonly<Record<string, string | undefined>>,
  port: string
): PhoneListenerConfig {
  portNumber("EIDO_GATE_PHONE_PORT", port)
  const allowed = env["EIDO_GATE_PHONE_ALLOWED_HOSTS"] ?? ""
  return {
    host: loopbackHost(env["EIDO_GATE_PHONE_HOST"] ?? "127.0.0.1"),
    port: Number(port),
    basePath: basePath(env["EIDO_GATE_PHONE_BASE_PATH"] ?? ""),
    allowedHosts: allowed
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== ""),
  }
}

export type RunningGate = {
  /** The phone listener's port and the Host headers it answers, when it runs. */
  phone?: { port: number; allowedHosts: readonly string[] }
  /** The read egress proxy's loopback port, when it runs. */
  egress?: { port: number }
  close: () => Promise<void>
}

/** A mailbox an inbox can be cleared in; `open` makes its sorter, which a trial has no use for. */
type Sortable = {
  connector: string
  open: (
    db: DatabaseSync,
    openVault: (vault: VaultConfig) => Vault
  ) => MailSorter
}

function sortable({ sorters, bridge, gmail }: GateConfig): Sortable[] {
  if (sorters !== undefined)
    return sorters.map((sorter) => ({
      connector: sorter.connector,
      open: () => sorter,
    }))
  return [
    ...(bridge === undefined
      ? []
      : [
          {
            connector: PROTON_CONNECTOR,
            open: (_db, openVault) =>
              createProtonSorter({
                config: bridge.config,
                vault: openVault(bridge.vault),
              }),
          } satisfies Sortable,
        ]),
    ...(gmail === undefined
      ? []
      : [
          {
            connector: GMAIL_CONNECTOR,
            open: (db, openVault) =>
              createGmailSorter({
                db,
                vault: openVault(gmail.vault),
                clientId: gmail.clientId,
              }),
          } satisfies Sortable,
        ]),
  ]
}

/** What the policy loads from, and the writers it asks for: the same for a live start and a trial. */
function policySource(config: GateConfig): {
  tracker: CalendarTracker
  calendarOwner: string
  writers: readonly UpstreamWriter[]
  mailboxes: readonly Sortable[]
  options: PolicyOptions
} {
  // Stored attendees are read from the calendar connector's sent record (#21, #290).
  const tracker = config.calendarTracker ?? globalCalendarTracker
  // A calendar invitation needs an address to go to: without one no Proton Calendar writer is
  // registered, and policy refuses its kinds.
  const calendarOwner = config.calendarOwnerAddress ?? ""
  const writers = [
    ...bridgeWriters(calendarOwner),
    ...GMAIL_WRITERS,
    ...THINGS_WRITERS,
    ...APPLE_WRITERS,
    MESSAGES_WRITER,
  ]
  const mailboxes = sortable(config)
  return {
    tracker,
    calendarOwner,
    writers,
    mailboxes,
    options: {
      dataDir: config.dataDir,
      // Owner addresses and allowed roots come from the gate-owned owner-config.json (#167).
      ownerAddresses: [],
      allowedRoots: [],
      ownerConfigPath: join(config.dataDir, OWNER_CONFIG_FILE),
      storedAttendees:
        config.storedAttendees ?? createStoredAttendeesReader(tracker),
      storedStart: createStoredStartReader(tracker),
      hasWriter: writerLookup(writers, mailboxes),
    },
  }
}

/**
 * The gate's trial start (ADR 0029, `EIDO_TRIAL=1`): checks what a live start needs, answers
 * `GET /trial` on the phone port, and does nothing else. It throws only when there is no port to
 * answer on.
 */
export async function runTrial(
  env: Readonly<Record<string, string | undefined>>,
  vaultFactory: (config: VaultConfig) => Pick<Vault, "get"> = createVault,
  controlStoreFactory: (keychainPath: string) => Pick<ControlStore, "load"> = (
    path
  ) => new KeychainControlStore({ path }),
  unlockKeychain: (keychainPath: string) => Promise<void> = (path) =>
    unlockFromStdin(path, process.stdin)
): Promise<{ port: number; close: () => Promise<void> }> {
  const port = env["EIDO_GATE_PHONE_PORT"] ?? ""
  if (port === "") throw new Error("a trial needs EIDO_GATE_PHONE_PORT")
  const phone = phoneConfig(env, port)
  // The gate's own log is opened once the settings say where; until then the process's output is it.
  let log: Log = (event, fields) => {
    process.stderr.write(`${event} ${JSON.stringify(fields ?? {})}\n`)
  }
  const outcome = await tryGate(
    () => {
      const config = gateConfig(env)
      assertOneKeychain(config)
      secureDataDir(config.dataDir)
      log = fileLog(join(config.dataDir, GATE_LOG_FILE))
      const { vault, keychainUnlock, controlCheckpoint, push, fileHelper } =
        config
      return {
        dbPath: join(config.dataDir, CONTROL_DB_FILE),
        webAuthn: config.webAuthn,
        policy: policySource(config).options,
        ...(vault === undefined
          ? {}
          : {
              vault: () => vaultFactory(vault),
              cleanPath: join(config.dataDir, CLEAN_DB_FILE),
              standInsPath: join(config.dataDir, STAND_INS_DB_FILE),
            }),
        ...(keychainUnlock === undefined
          ? {}
          : { unlock: () => unlockKeychain(keychainUnlock.path) }),
        ...(controlCheckpoint === undefined
          ? {}
          : {
              checkpoint: {
                store: () =>
                  controlStoreFactory(controlCheckpoint.keychainPath),
                lockPath: controlCheckpoint.lockPath,
              },
            }),
        ...(push === undefined ? {} : { pushSubject: push.subject }),
        ...(fileHelper === undefined
          ? {}
          : { fileHelper: { ...fileHelper, copyParent: config.dataDir } }),
      }
    },
    (problem, error) => log("trial_failed", { problem, ...errorFields(error) })
  )
  log("trial", { ...outcome })
  return serveTrial({ ...outcome, ...trialCommit(env) }, phone, log)
}

/**
 * Opens the control DB, loads the policy and listens on both sockets, and on the phone port
 * when configured. `now` is the session clock; tests move it.
 */
export async function runGate(
  config: GateConfig,
  now: Clock = () => new Date(),
  vaultFactory: (config: VaultConfig) => Vault = createVault,
  controlStoreFactory: (keychainPath: string) => ControlStore = (path) =>
    new KeychainControlStore({ path }),
  unlockKeychain: (keychainPath: string) => Promise<void> = (path) =>
    unlockFromStdin(path, process.stdin),
  retrySchedule?: RetrySchedule
): Promise<RunningGate> {
  assertOneKeychain(config)
  secureDataDir(config.dataDir)
  const log = fileLog(join(config.dataDir, GATE_LOG_FILE))
  // Before anything opens the vault or the control checkpoint. A rejected passphrase stops the
  // start; the error names no secret, and neither does the log line.
  if (config.keychainUnlock !== undefined) {
    try {
      await unlockKeychain(config.keychainUnlock.path)
    } catch (error) {
      log("keychain_unlock_failed", {
        reason: error instanceof KeychainUnlockError ? error.reason : "helper",
      })
      throw error
    }
    log("keychain_unlocked")
  }
  const controlDbPath = join(config.dataDir, CONTROL_DB_FILE)
  secureDatabase(controlDbPath)
  const db: DatabaseSync = openControlDb(controlDbPath)
  secureDatabase(controlDbPath)
  let checkpoint: ControlCheckpoint | undefined
  // Set once the gate has started; a gate that started locked finishes starting through it (#870).
  let onVerified: (() => void) | undefined
  // A secret read that finds the keychain locked moves the checkpoint into keychain_locked and
  // starts its retry, so a keychain that locks while the gate runs is noticed and recovers (#878).
  // Every vault is on the checkpoint's keychain (assertOneKeychain), so the retry's own load
  // stays locked while any vault's does and the checkpoint cannot flap (#919).
  const openVault = (vault: VaultConfig): Vault =>
    reportingLocks(vaultFactory(vault), () => {
      reportKeychainLocked(db)
    })
  const servers: Server[] = []
  let notifier: ReturnType<typeof createPushNotifier> | undefined
  let phone: RunningGate["phone"]
  let egressProxy: Awaited<ReturnType<typeof startEgressProxy>> | undefined
  let assistantAgent: AssistantAgent | undefined
  let assistantWork: AssistantWork | undefined
  let helperCopy: FileHelperCopy | undefined
  const passCopies = new Map<PassManager, FileHelperCopy>()
  let drive: DriveReader | undefined
  let stopUpdateWatch: (() => void) | undefined
  let standIns: StandIns | undefined
  let lapses: LapseSweep | undefined
  let outages: OutageWatch | undefined
  let clean: CleanStore | undefined
  let cleanSweep: NodeJS.Timeout | undefined
  let mailSorts: MailSorts | undefined
  try {
    // Before anything can be approved or run: what waited in a backup may have run since.
    const restored = settleRestored(db)
    if (restored !== undefined) log("database_restored", { letGo: restored })
    if (config.googleDailyRequests !== undefined)
      configureGoogleDailyRequestLimit(db, config.googleDailyRequests)
    // The chain is otherwise verified only on demand; check it once at startup and say so loudly.
    // A broken chain does not stop the gate: the owner needs it up to see and repair it.
    const seen = createSeen()
    const chain = checkedChain(db, seen)
    if (!chain.ok) {
      log("audit_chain_broken", {
        brokenAtSeq: chain.brokenAtSeq,
        reason: chain.reason,
      })
    }
    // Before anything reads connector, policy or credential authority from the database: it is
    // used only while it matches the checkpoint held outside it. A mismatch is reported, and every
    // authority read then refuses until the owner runs supervised recovery.
    if (config.controlCheckpoint !== undefined) {
      const logChange = logCheckpointChange(log)
      checkpoint = attachControlCheckpoint(db, {
        store: controlStoreFactory(config.controlCheckpoint.keychainPath),
        lockPath: config.controlCheckpoint.lockPath,
        ...(retrySchedule === undefined ? {} : { schedule: retrySchedule }),
        onChange: (denied) => {
          logChange(denied)
          if (denied === undefined) onVerified?.()
        },
      })
      const denied = checkpoint.denied()
      if (denied !== undefined)
        log("control_checkpoint_denied", { reason: denied })
    }
    const reviewed = (connector: string) =>
      readReviewedManifest(config.dataDir, connector)
    const { tracker, calendarOwner, writers, mailboxes, options } =
      policySource(config)
    const sorters = mailboxes.map(({ open }) => open(db, openVault))
    const overlayErrors = startGate(db, options, config.webAuthn)
    const push =
      config.push === undefined
        ? undefined
        : { ...config.push, keys: openVault(config.push.vault) }
    const readKey = async (vault: Vault): Promise<string> => {
      let key = await vault.get(VAPID_KEY)
      if (key === undefined) {
        key = generateVapidPrivateKey()
        await vault.set(VAPID_KEY, key)
      }
      vapidPublicKey(key)
      return key
    }
    // A gate started locked checks the push key once the checkpoint verifies. Until then the
    // push routes are denied with every phone route, since phone sessions need the checkpoint.
    const preparePush = async (): Promise<void> => {
      if (push === undefined) return
      const key = await readKey(push.keys)
      checkVapidKey(key, push.subject)
      const apns =
        push.apns === undefined
          ? undefined
          : createApnsSender({
              ...push.apns,
              key: () => push.keys.get(APNS_KEY),
              now: () => now().getTime(),
            })
      if (apns !== undefined) {
        // Names whether the key is there and usable, never any part of it.
        const pem = await push.keys.get(APNS_KEY)
        if (pem === undefined) log("apns_key_missing", {})
        else if (!isApnsKey(pem)) log("apns_key_invalid", {})
      }
      notifier = createPushNotifier({
        db,
        privateKey: () => readKey(push.keys),
        subject: push.subject,
        fetch,
        now: () => now().getTime(),
        windowMs: push.windowMs,
        ...(apns === undefined ? {} : { apns }),
        onAlert: (result) => {
          seen.alert = result
        },
        onApnsKey: (accepted) => {
          seen.apnsKey = accepted
        },
      })
    }
    let profileAudit: ProfileAudit | undefined
    const prepareProfileAudit = async (): Promise<void> => {
      if (config.profileAudit === undefined) return
      try {
        profileAudit = await initializeProfileAudit(
          db,
          openVault(config.profileAudit.vault),
          config.profileAudit.epoch
        )
      } catch {
        log("profile_audit_unavailable", {})
      }
    }
    // A gate started locked reads these secrets only once the checkpoint verifies (#870).
    const prepareSecrets = async (): Promise<void> => {
      await prepareProfileAudit()
      await preparePush()
    }
    if (!policyPending()) await prepareSecrets()
    if (config.fileHelper !== undefined) {
      await assertFileHelperInstall(config.fileHelper.path)
      // From here on only this private copy runs, never the configured path (#903).
      helperCopy = await installFileHelperCopy(
        config.fileHelper,
        config.dataDir
      )
    }
    for (const manager of PASS_MANAGER_NAMES) {
      const command = config.passCommands?.[manager]
      if (command === undefined) continue
      // The owner's own copy updates itself, so a pin that no longer matches is expected. That
      // manager is then off until the pin is renewed; it is no reason for the gate not to start
      // (ADR 0021).
      const copy = await installPassCommand(
        command,
        join(config.dataDir, PASS_DIRS[manager])
      )
      if (copy === undefined) log("pass_cli_refused", { manager })
      else passCopies.set(manager, copy)
    }
    // No fallback: with a bridge configured, a call it cannot carry fails.
    const sessionBridge =
      config.sessionBridge === undefined
        ? undefined
        : createSessionBridge(
            config.sessionBridge.socketPath,
            config.sessionBridge.ownerUid
          )
    const nativeFiles =
      helperCopy === undefined
        ? undefined
        : fileHelper(helperCopy, sessionBridge)
    const fileReads =
      nativeFiles === undefined
        ? undefined
        : createFileReads(db, nativeFiles, seen)
    // FileVault refuses to open without the explicit development flag.
    const mail =
      config.bridge === undefined
        ? undefined
        : createProtonBridge({
            config: config.bridge.config,
            vault: openVault(config.bridge.vault),
            onCertificate: (trusted) => {
              seen.bridgeCertificateChanged = !trusted
            },
          })
    const gmailOptions =
      config.gmail === undefined
        ? undefined
        : {
            db,
            vault: openVault(config.gmail.vault),
            seen,
            clientId: config.gmail.clientId,
          }
    const gmail =
      gmailOptions === undefined ? undefined : gmailWriteTransport(gmailOptions)
    const egressOptions =
      config.egress === undefined
        ? undefined
        : {
            db,
            vault: openVault(config.egress.vault),
            seen,
            clientIds: config.egress.clientIds,
          }
    const readProbes: Record<string, ConnectorProbe> =
      egressOptions === undefined
        ? {}
        : Object.fromEntries(
            READ_CONNECTORS.filter(
              ({ connector }) =>
                egressOptions.clientIds[connector] !== undefined
            ).map(({ connector, probeUrl }) => [
              connector,
              egressProbe(egressOptions, connector, probeUrl),
            ])
          )
    const basicUrlConnectors = config.egress?.basicUrlConnectors ?? []
    if (egressOptions !== undefined)
      for (const { connector, probeUrl } of BASIC_URL_READ_CONNECTORS)
        if (basicUrlConnectors.includes(connector))
          readProbes[connector] = egressProbe(
            egressOptions,
            connector,
            probeUrl
          )
    const gmailProbes = [
      ...(gmailOptions === undefined ? [] : [gmailProbe(gmailOptions)]),
      ...(readProbes[GMAIL_CONNECTOR] === undefined
        ? []
        : [readProbes[GMAIL_CONNECTOR]]),
    ]
    // The checks the control socket runs after the owner connects a connector (#98). Both Proton
    // connectors sign in to Bridge with the one stored password. Gmail is healthy only when each
    // of its configured clients (compose and read) can make its read.
    // EventKit goes to the session bridge, else to the Helper's own LaunchAgent (#1263).
    const appleBridge =
      sessionBridge ??
      (config.eventKitAgent === undefined
        ? undefined
        : createSessionBridge(
            config.eventKitAgent.socketPath,
            config.eventKitAgent.ownerUid
          ))
    const appleRunner = createAppleRunner(
      config.appleHelper,
      appleBridge === undefined ? {} : { bridge: appleBridge }
    )
    const apple = watchReminders(createAppleReads(appleRunner), {
      db,
      now: () => now().getTime(),
    })
    // Reads and writes share it, so a list read that began before a write is not handed out after it.
    const thingsScripts = oneListAtATime(thingsRunner(sessionBridge))
    const things = watchThings(thingsScripts, {
      db,
      now: () => now().getTime(),
    })
    const about: AboutSources = {
      calendar: tracker,
      mail: {
        ...(gmailOptions === undefined
          ? {}
          : {
              [GMAIL_CONNECTOR]: (ids: readonly string[]) =>
                gmailSummaries(gmailOptions, ids),
            }),
        ...(mail === undefined
          ? {}
          : { [PROTON_CONNECTOR]: (ids) => mail.summaries(ids) }),
      },
      ...(config.appleHelper === undefined ? {} : { reminders: apple }),
    }
    const messages =
      config.messagesReader === undefined
        ? undefined
        : createMessagesReader(
            config.messagesReader.socketPath,
            config.messagesReader.ownerUid
          )
    const conversation = conversationCheck(db, {
      ...(gmailOptions === undefined
        ? {}
        : { [GMAIL_CONNECTOR]: gmailConversation(gmailOptions) }),
      ...(mail === undefined
        ? {}
        : { [PROTON_CONNECTOR]: bridgeConversation(mail) }),
      ...(messages === undefined
        ? {}
        : {
            [MESSAGES_CONNECTOR]: messagesConversation(db, messages),
          }),
    })
    const probes: ConnectorProbes = {
      ...readProbes,
      ...(config.appleHelper === undefined
        ? {}
        : { [APPLE_CONNECTOR]: appleProbe(apple) }),
      [THINGS_CONNECTOR]: thingsProbe(things),
      ...(messages === undefined
        ? {}
        : { [MESSAGES_CONNECTOR]: messagesProbe(messages) }),
      ...(gmailProbes.length === 0
        ? {}
        : { [GMAIL_CONNECTOR]: allProbes(gmailProbes) }),
      ...(mail === undefined
        ? {}
        : {
            [PROTON_CONNECTOR]: bridgeProbe(mail),
            [PROTON_CALENDAR_CONNECTOR]: bridgeProbe(mail),
          }),
    }
    const supervisor =
      config.supervisorSocketPath === undefined
        ? undefined
        : createSupervisorClient({ socketPath: config.supervisorSocketPath })
    const openedVault =
      config.vault === undefined ? undefined : openVault(config.vault)
    const stored = createStored(openedVault, () => now().getTime())
    // Every sign-in, key and link the app takes goes in through it, so `stored` sees each change.
    const secretVault =
      openedVault === undefined ? undefined : stored.watch(openedVault)
    const bridgePin = config.bridge?.config
    const bridge =
      bridgePin?.certificateSha256 === undefined ||
      bridgePin.certificatePath === undefined
        ? undefined
        : {
            certificateSha256: bridgePin.certificateSha256,
            certificatePath: bridgePin.certificatePath,
            address: bridgePin.username,
          }
    // A stored Bridge password belongs to the pin it was sealed under (#661).
    if (bridge !== undefined && secretVault !== undefined)
      await reconcileBridgePin(db, secretVault, bridge.certificateSha256)
    const google =
      config.google === undefined || secretVault === undefined
        ? undefined
        : {
            db,
            vault: secretVault,
            flows: new GoogleFlows(),
            redirectUri: config.google.redirectUri,
            webOrigin: config.webAuthn.origin,
            clientIds: config.google.clientIds,
            probes,
            reviewedManifest: reviewed,
          }
    // Policy is read through the getter, so only routes that use it are denied while a gate that
    // started locked waits for its checkpoint to verify.
    const gate = runningGate()
    // A manager with no copy still has its reader, which can run nothing but can drop a session.
    const readerOptions = (manager: PassManager, vault: Vault) => ({
      binary: async () => passCopies.get(manager)?.verified(),
      vault,
      sessionDir: join(config.dataDir, PASS_DIRS[manager], "session"),
    })
    const pass: PassReaders | undefined =
      secretVault === undefined
        ? undefined
        : {
            proton_pass: createPassCli(
              readerOptions("proton_pass", secretVault)
            ),
            onepassword: createOpCli(readerOptions("onepassword", secretVault)),
            bitwarden: createBwsCli({
              ...readerOptions("bitwarden", secretVault),
              server:
                config.bitwardenServerUrl === undefined
                  ? {}
                  : { url: config.bitwardenServerUrl },
            }),
          }
    const passCommands: PassCommandStates = Object.fromEntries(
      PASS_MANAGER_NAMES.filter(
        (manager) => config.passCommands?.[manager] !== undefined
      ).map((manager) => [
        manager,
        passCopies.has(manager) ? "ready" : "refused",
      ])
    )
    // Starts no process until a signed folder is read (ADR 0022).
    drive =
      secretVault === undefined
        ? undefined
        : createDriveReader({
            // The one thing the pf allowlist cannot know beforehand (`infra/host/egress.ts`).
            onUnreachable: (host) => log("proton_drive_unreachable", { host }),
          })
    const driveReader = drive
    // The accounts an email of a routine or of the assistant can be sent from now.
    const senders = () =>
      mailSenders({
        db: gate.db,
        ...(gmailOptions === undefined ? {} : { gmail: gmailOptions.vault }),
        ...(config.bridge === undefined
          ? {}
          : {
              proton: {
                address: config.bridge.config.username,
                vault: openVault(config.bridge.vault),
              },
            }),
      })
    // Without this table hidden people are only hidden, so a file it can't open stops nothing.
    if (secretVault !== undefined)
      try {
        standIns = openStandIns({
          path: join(config.dataDir, STAND_INS_DB_FILE),
          vault: secretVault,
        })
      } catch {
        log("stand_ins_unavailable")
      }
    const hiddenPeople = standIns
    const findKey = (vendor: InferenceVendor) =>
      vendorKey(
        {
          db: gate.db,
          ...(secretVault === undefined ? {} : { vault: secretVault }),
          ...(pass === undefined ? {} : { pass }),
          seen,
        },
        vendor
      )
    // The cleaner is a convenience: a file it can't open leaves it off, and the gate still starts.
    if (secretVault !== undefined)
      try {
        clean = openCleanStore({
          path: join(config.dataDir, CLEAN_DB_FILE),
          vault: secretVault,
          now,
        })
      } catch {
        log("clean_store_unavailable")
      }
    const cleanStore = clean
    // A saved text goes on its day, whether or not anyone opens the cleaner again.
    if (cleanStore !== undefined)
      cleanSweep = setInterval(() => {
        try {
          cleanStore.sweep()
        } catch {
          log("clean_sweep_failed")
        }
      }, CLEAN_SWEEP_MS).unref()
    const outside = createOutsideInference({
      db: gate.db,
      vendorKey: findKey,
      onVendor: (vendor, answer, headroom) => {
        seen.vendors.set(vendor, answer)
        if (headroom !== "off") seen.headroom = headroom === "used"
      },
      sensitivity: () => gate.policy.sensitivity,
      headroom: config.headroom,
      log,
    })
    const messagesScripts = runsMessagesScripts(config)
    const messagesSendingCheck = messagesScripts
      ? createSendingCheck(gate.db)
      : undefined
    const coreFacts = createCoreFacts()
    const facts = () =>
      healthFacts({
        db: gate.db,
        seen,
        stored,
        clean: cleanStore,
        standIns,
        vault: secretVault,
        core: coreFacts,
        reviewed,
        configured: {
          gmail: {
            read: config.egress?.clientIds[GMAIL_CONNECTOR] !== undefined,
            write: config.gmail !== undefined,
          },
          drive: config.egress?.clientIds[DRIVE_CONNECTOR] !== undefined,
          simplefin: basicUrlConnectors.includes(SIMPLEFIN_CONNECTOR),
          fileHelper: nativeFiles !== undefined,
          passCommands,
          alertKey: push === undefined ? undefined : VAPID_KEY,
          apns: push?.apns !== undefined,
          checksSending: messagesScripts,
          assistant: config.assistant !== undefined,
          headroom: config.headroom !== undefined,
        },
        log,
        now,
      })
    const state = () => ({
      about,
      vendorKey: findKey,
      outside,
      seen,
      coreFacts,
      facts,
      probes,
      conversation,
      ...(messages === undefined ? {} : { messages }),
      ...(messagesSendingCheck === undefined ? {} : { messagesSendingCheck }),
      ...(google === undefined ? {} : { google }),
      ...(secretVault === undefined ? {} : { vault: secretVault }),
      ...(bridge === undefined ? {} : { bridge }),
      ...(pass === undefined ? {} : { pass }),
      passCommands,
      ...(driveReader === undefined ? {} : { drive: driveReader }),
      ...(hiddenPeople === undefined ? {} : { standIns: hiddenPeople }),
      ...(cleanStore === undefined ? {} : { clean: cleanStore }),
      ...(mailSorts === undefined ? {} : { mailSorts }),
      fileHelper: nativeFiles,
      files: fileReads,
      ...(config.assistant === undefined
        ? {}
        : { assistantSurfaces: config.assistant.surfaces }),
      db: gate.db,
      options: gate.options,
      webAuthn: gate.webAuthn,
      get policy() {
        return gate.policy
      },
      profileAudit,
      backupStampPath: config.backupStampPath ?? defaultBackupStampPath(),
      reviewedManifest: reviewed,
      ...(supervisor === undefined ? {} : { supervisor }),
      mailSenders: senders,
      notifyPending: notifier?.notifyPending,
      notifyRoutine: async (about: RoutineAlert) =>
        notifier?.notifyRoutine(about),
      ...(push === undefined
        ? {}
        : {
            ...(push.apns === undefined ? {} : { apns: true }),
            nudge: {
              threshold: push.nudgeThreshold,
              windowMs: push.nudgeWindowMs,
            },
            push: {
              publicKey: async () => vapidPublicKey(await readKey(push.keys)),
              notifyPending: () => notifier?.notifyPending(),
              notifyRecovery: async () => notifier?.notifyRecovery(),
              notifyExecution: async (outcome: ExecutionNotRun) =>
                notifier?.notifyExecution(outcome),
              probe: async () => (await notifier?.probe()) ?? [],
            },
          }),
    })
    // Register only gate-owned adapters. A missing Bridge still takes a Proton intent through
    // the executor, where the attempted write is claimed and its failure is recorded.
    const protonTransport =
      mail === undefined
        ? () => Promise.reject(new Error("Bridge is not configured"))
        : bridgeTransport(mail, { tracker, ownerAddress: calendarOwner })
    const thingsTransport = createThingsTransport(thingsScripts)
    const appleTransport = createAppleTransport(appleRunner)
    const messagesTransport = createMessagesTransport({
      bridge: sessionBridge,
      direct: messagesScripts ? directMessagesSender() : undefined,
      reader: messages,
      allowlist: () => approvedMessagesAllowlist(db),
    })
    const recheck = (id: string) =>
      recheckOpenConnector({ db, probes, now: () => now().getTime() }, id)
    mailSorts = createMailSorts({ db, sorters, now, recheck, log })
    const executor = createExecutor(
      db,
      writers,
      (request) =>
        request.connector === GMAIL_CONNECTOR
          ? gmail === undefined
            ? Promise.reject(new Error("Gmail is not configured"))
            : gmail(request)
          : request.connector === PROTON_CONNECTOR ||
              request.connector === PROTON_CALENDAR_CONNECTOR
            ? protonTransport(request)
            : request.connector === THINGS_CONNECTOR
              ? thingsTransport(request)
              : request.connector === APPLE_CONNECTOR
                ? appleTransport(request)
                : request.connector === MESSAGES_CONNECTOR
                  ? messagesTransport(request)
                  : Promise.reject(
                      new Error("no write transport for connector")
                    ),
      nativeFiles,
      conversation,
      mailSorts
    )
    const execute = (id: string) => executor.execute(id)
    // The owner is waiting on these: a decision or a retry.
    const executeApproved = async (id: string) => {
      await recheck(id)
      return execute(id)
    }
    // The data plane and the assistant run only what needs no approval, and drop its result.
    const many = manyChanges(db)
    const executeAlone = executeUnasked(
      db,
      execute,
      (outcome) => notifier?.notifyUnaskedExecution(outcome),
      (id) => {
        const changes = many(id)
        return changes && notifier?.notifyManyChanges(changes)
      }
    )
    const executeLeftOver = executeUnasked(db, execute, (outcome) =>
      notifier?.notifyExecution(outcome)
    )
    onConnectorStopped(db, () => {
      void notifier?.notifyConnectorStopped().catch(() => undefined)
    })
    // The work channel core polls for the assistant's core-backed tools (#1337); off with the
    // assistant, so GET /assistant/work answers 404 and core's poller backs off.
    if (config.assistant !== undefined)
      assistantWork = createAssistantWork({
        access: (asOf) => {
          const { db: current, policy } = state()
          return accessInForce(current, policy.sensitivity, asOf)
        },
      })
    const dataPlaneRoutes = dataPlaneHandler(
      state,
      mail,
      executeAlone,
      things,
      apple,
      assistantWork
    )
    const dataPlane = createGateServer("data-plane", dataPlaneRoutes, log)
    const control = createGateServer("control", controlHandler(state, now), log)
    servers.push(dataPlane, control)
    await listen(dataPlane, config.socketPath, DATA_PLANE_SOCKET_MODE)
    await listen(control, config.controlSocketPath, CONTROL_SOCKET_MODE)
    if (config.phone !== undefined) {
      const options = config.phone
      // The listen address carries the port, known only once the server listens. Until then no
      // Host is allowed, so nothing is answered with anything but 421.
      const handlerFor = (allowedHosts: readonly string[]): Handler =>
        phoneHandler({
          gate: state,
          allowedHosts,
          basePath: options.basePath,
          now,
          execute: executeApproved,
          undo: (id) => executor.undo(id),
        })
      let handler = handlerFor([])
      const server = createGateServer(
        "phone",
        (request) => handler(request),
        log
      )
      servers.push(server)
      const port = await listenTcp(server, options.host, options.port)
      const listenHost = hostHeader(options.host, port)
      const allowedHosts = [
        listenHost,
        ...options.allowedHosts.filter((allowed) => allowed !== listenHost),
      ]
      handler = handlerFor(allowedHosts)
      phone = { port, allowedHosts }
    }
    if (egressOptions !== undefined && config.egress !== undefined) {
      egressProxy = await startEgressProxy({
        ...egressOptions,
        port: config.egress.port,
        reviewedManifest: reviewed,
        now: () => now().getTime(),
      })
    }
    onVerified = () => {
      finishLockedStart({
        pending: policyPending,
        resume: resumeGate,
        prepare: prepareSecrets,
        log,
      })
      // A batch the last run of the gate did not finish goes on now, and nobody waits for a reply.
      if (!policyPending()) mailSorts?.resume(executeLeftOver)
    }
    // The checkpoint may have verified while the gate was still starting.
    if (checkpoint?.denied() === undefined) onVerified()
    // Only once the gate runs: a start that fails has to stay part of the time eido was away.
    const watch = startOutageWatch({ db, now: () => now().getTime(), log })
    outages = watch
    // The remote assistant link (#1186): outbound to the relay's loopback agent port only. Its
    // reads run through the data-plane routes in process. The connection is one party, and what it
    // is offered, gets and may do follows the owner's access rules (ADR 0023), read live.
    if (config.assistant !== undefined && secretVault !== undefined) {
      const vault = secretVault
      const ceiling = config.assistant.surfaces
      const access = {
        party: REMOTE_ASSISTANT,
        access: () => accessState(state().db),
      }
      const server = createAssistantServer({
        offers: () => offeredTools(state().db, ceiling, access),
        context: () => {
          const current = state()
          return {
            ...access,
            db: current.db,
            policy: current.policy,
            dataPlane: dataPlaneRoutes,
            ...(current.notifyPending === undefined
              ? {}
              : { notifyPending: current.notifyPending }),
            execute: executeAlone,
            mailSenders: senders,
            surfaces: ceiling,
            ...(current.messages === undefined
              ? {}
              : { messages: current.messages }),
            ...(assistantWork === undefined ? {} : { work: assistantWork }),
            now: () => now().getTime(),
          }
        },
        // While the keychain is locked nobody can be told apart, and a call goes on without it.
        people: async () =>
          hiddenPeople?.reader(REMOTE_ASSISTANT).catch(() => undefined),
      })
      assistantAgent = startAssistantAgent({
        setting: config.assistant,
        lastCallAt: lastToolCall(db),
        token: () => vault.get(ASSISTANT_TOKEN_KEY),
        handle: server.handle,
        toolsFingerprint: server.fingerprint,
        onLink: watch.relay,
        log,
      })
      seen.assistant = assistantAgent.status
    }
    // An update that started this gate, or went back to it, is written down once it has ended.
    if (supervisor !== undefined)
      stopUpdateWatch = watchUpdateEnd({ supervisor, db, log })
    lapses = startLapseSweep({
      db,
      now: () => now().getTime(),
      check: conversation,
      log,
    })
    log("started", {
      socket: config.socketPath,
      controlSocket: config.controlSocketPath,
      phonePort: phone?.port ?? "off",
      egressPort: egressProxy?.port ?? "off",
      assistant:
        config.assistant === undefined
          ? "off"
          : config.assistant.surfaces.join("+"),
      mail: mail === undefined ? "off" : "bridge",
      overlayErrors: overlayErrors.length,
      settings: (config.settingNames ?? []).join(","),
    })
  } catch (error) {
    stopUpdateWatch?.()
    outages?.stop()
    await lapses?.stop()
    await assistantAgent?.stop()
    assistantWork?.stop()
    notifier?.close()
    await mailSorts?.close()
    await egressProxy?.close()
    await Promise.all(servers.filter((s) => s.listening).map(close))
    stopGate()
    checkpoint?.close()
    db.close()
    await helperCopy?.remove()
    for (const copy of passCopies.values()) await copy.remove()
    drive?.close()
    standIns?.close()
    clearInterval(cleanSweep)
    clean?.close()
    throw error
  }
  return {
    ...(phone === undefined ? {} : { phone }),
    ...(egressProxy === undefined
      ? {}
      : { egress: { port: egressProxy.port } }),
    close: async () => {
      stopUpdateWatch?.()
      outages?.stop()
      await lapses?.stop()
      await assistantAgent?.stop()
      assistantWork?.stop()
      notifier?.close()
      // Before the database closes, so that it writes down where it is; after the notifier, since a
      // batch that goes on at the next start is nothing to alert about.
      await mailSorts?.close()
      await egressProxy?.close()
      await Promise.all(servers.map(close))
      stopGate()
      checkpoint?.close()
      db.close()
      await helperCopy?.remove()
      for (const copy of passCopies.values()) await copy.remove()
      drive?.close()
      standIns?.close()
      clearInterval(cleanSweep)
      clean?.close()
      log("stopped")
    },
  }
}

/**
 * Finishes the start of a gate that started with the control checkpoint locked, once it verifies
 * (#870): loads the policy, then reads the push key and the profile-audit key. A load that fails
 * leaves the gate denying policy reads, and says so in the log; a push key that cannot be read
 * leaves push off, and says so.
 * Fixed event names only. Does nothing for a gate that already has its policy.
 */
export function finishLockedStart(steps: {
  pending: () => boolean
  resume: () => string[]
  prepare: () => Promise<void>
  log: Log
}): void {
  if (!steps.pending()) return
  let overlayErrors: string[]
  try {
    overlayErrors = steps.resume()
  } catch {
    steps.log("policy_load_failed")
    return
  }
  // The count only, as `started` logs it for a normal start.
  steps.log("policy_loaded", { overlayErrors: overlayErrors.length })
  steps.prepare().catch(() => {
    steps.log("push_unavailable")
  })
}

/**
 * Logs each move of the control-state denial after start (a locked keychain is loaded again on a
 * timer): fixed event names and the reason only, never record contents.
 */
export function logCheckpointChange(
  log: Log
): (denied: DenyReason | undefined) => void {
  return (denied) => {
    if (denied === undefined) log("control_checkpoint_verified")
    else log("control_checkpoint_denied", { reason: denied })
  }
}

/** One probe over several clients: the first outcome that is not ok, or ok. */
export function allProbes(probes: readonly ConnectorProbe[]): ConnectorProbe {
  return async () => {
    for (const probe of probes) {
      const outcome = await probe()
      if (outcome !== "ok") return outcome
    }
    return "ok"
  }
}

if (import.meta.main) {
  const gate = trialRequested(process.env)
    ? await runTrial(process.env)
    : await runGate(gateConfig(process.env))
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void gate.close().then(() => process.exit(0))
    })
  }
}
