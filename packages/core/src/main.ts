import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import {
  GateUnconfirmedError,
  createAssistantWorkClient,
  createAuditClient,
  createInferenceClient,
  createIntentClient,
  createFileClient,
  createHealthClient,
  createProtonDriveClient,
  createMailSortClient,
  createProtonMailClient,
  createAppleClient,
  createThingsClient,
  createMessagesClient,
  createSettingsClient,
  createRoutineClient,
} from "@eido/gate"
import type { IntentClient, SettingsClient, ThingsClient } from "@eido/gate"
import { AHEAD_TICK_INTERVAL_MS, createAhead } from "./access/ahead"
import { createChanges } from "./access/changes"
import { DAY_MS, createFacts } from "./access/facts"
import type { FactsDeps } from "./access/facts"
import { createLook } from "./access/look"
import { topicsIn } from "./access/rules"
import type { AccessModel } from "./access/model"
import { findPasswords } from "./access/passwords"
import { createReplies } from "./access/replies"
import { tryAccess } from "./access/try"
import type { UnaskedMail } from "./access/senders"
import type { WrittenTexts } from "./access/units"
import { createUnitReader } from "./access/units"
import { createAskOutside } from "./outside/outside"
import type { AskOutside } from "./ask/types"
import { assistantAsk } from "./assistant/ask"
import { replyTracking } from "./assistant/replies"
import { startAssistantWork } from "./assistant/work-poller"
import { createFilesFacade } from "./connectors/files/reads"
import {
  PROTON_DRIVE,
  PROTON_DRIVE_LIST_EVERY_MS,
  createProtonDriveSync,
} from "./connectors/proton-drive/sync"
import { createCoreHealth, modelCode } from "./health/facts"
import { createHealthReporter, HEALTH_TICK_MS } from "./health/report"
import {
  MESSAGES_CONNECTOR,
  createMessagesChoice,
  createMessagesSyncRuntime,
} from "./connectors/messages"
import type { FilesFacade } from "./connectors/files/reads"
import {
  FILES_CONNECTOR,
  FILES_SYNC_EVERY_MS,
  FILES_TICK_INTERVAL_MS,
  createScheduledFiles,
} from "./connectors/files/scheduled"
import { createSimpleFinClient } from "./connectors/simplefin/client"
import {
  SIMPLEFIN_CONNECTOR,
  SIMPLEFIN_SYNC_INTERVAL_MS,
  SIMPLEFIN_TICK_INTERVAL_MS,
  simplefinPlaneConfig,
} from "./connectors/simplefin/config"
import type { SimpleFinPlaneConfig } from "./connectors/simplefin/config"
import {
  createSimpleFinRuntime,
  withSimpleFinStatus,
} from "./connectors/simplefin/runtime"
import { ask } from "./ask/ask"
import { computeLeanings } from "./ask/capabilities"
import type { Leanings } from "./ask/capabilities"
import { runChat } from "./ask/chat"
import { codeAnswer } from "./ask/memories"
import { warmAsk } from "./ask/warm"
import { createEarlyWork } from "./ask/early"
import type { AskDeps, AskRoutingDeps, RouteHistory } from "./ask/types"
import type { Turn } from "./conversation/types"
import type { AskRole, AskSettingsDeps } from "./ask/settings"
import { cleanNames as findCleanNames } from "./clean/names"
import { voiceTurn as runVoiceTurn } from "./ask/voice"
import type { VoiceTurnCaller } from "./ask/voice"
import { createGateSettingsToolkit } from "./mcp"
import type { FileRootsReader } from "./mcp"
import { coverageLabel } from "./ask/answer"
import { errorFields, trialCommit, trialRequested } from "@eido/schemas"
import type {
  AskFigure,
  CheckCode,
  CoreApiAskReaders,
  CoreApiConnectorSyncStatus,
  Logger,
} from "@eido/schemas"
import { serveTrial, tryDataPlane } from "./trial"
import type { KeyObject } from "node:crypto"
import {
  createSessionCheck,
  createWebSessionKey,
  rolePublicKey,
} from "./api/caller-role"
import { basePath, listenCoreApi, loopbackHost } from "./api/listen"
import type { ApiDeps } from "./api/handler"
import type { CoreApi, LoopbackHost } from "./api/listen"
import type { UploadsDeps } from "./api/upload-route"
import type { SimpleFinSyncer } from "./api/simplefin-sync-route"
import type { SimpleFinAccountsDeps } from "./api/simplefin-accounts-route"
import { createConfirmCardResolver } from "./api/confirm-card-route"
import type { ConfirmCardResolver } from "./api/confirm-card-route"
import { createProposer } from "./api/proposal-route"
import type { ProposalRouteDeps } from "./api/proposal-route"
import { createEmailCatchUp } from "./catch-up/email"
import type { EmailCatchUp } from "./catch-up/email"
import { gmailCatchUpAccount, protonCatchUpAccount } from "./catch-up/read"
import type { CatchUpAccount } from "./catch-up/types"
import { createReplyPreparer } from "./prepared/prepare"
import { dropStalePreparations } from "./prepared/store"
import { createReplyDrafter } from "./api/reply-draft-route"
import { DEFAULT_CHARS_PER_TOKEN } from "./inference/budget"
import { emailConnectorChoices } from "./propose/email-connectors"
import { createProposalLimiter } from "./propose/limiter"
import { openIndex } from "./index/schema"
import { briefInputsReady } from "./brief/index"
import { createRoutines } from "./routines/index"
import { dropStaleAnswers } from "./routines/store"
import type { RoutineGate, Routines } from "./routines/index"
import { assertKnownLedger, openDataDb } from "./ledger/db"
import {
  connectModelClient,
  loopbackBaseUrl,
  readContextTokens,
  readModelId,
  createInferenceQueue,
  createAppleOnDeviceClient,
  createSmallModelClient,
  pairModels,
} from "./inference/index"
import { LedgerError } from "./ledger/errors"
import { createObligationStateStore } from "./ledger/obligation-state"
import type { ObligationStateStore } from "./ledger/obligation-state"
import type { MailOwner } from "./mail/list"
import { createConversationOrder } from "./conversation/order"
import { createConversationStore } from "./conversation/store"
import type { ConversationStore } from "./conversation/store"
import type { PromptMemories } from "./memory/prompt"
import { createMemoryStore } from "./memory/store"
import { queueForTurns, turnMemories } from "./memory/turn"
import type { MemoryStore } from "./memory/types"
import { openConversationIndex } from "./conversation/search-index"
import {
  compactConversation,
  dispatchCommand,
  runDigestSweep,
  storedSummary,
} from "./conversation/index"
import { DEFAULT_DIGEST_IDLE_TTL_MINUTES } from "./conversation/digest"
import type { DigestFailures } from "./conversation/digest"
import { createProfileStore, readDefaultEntityId } from "./profile/store"
import type { ProfileStore } from "./profile/store"
import { ownersTimezone } from "./profile/timezone"
import { createAccessAuditor } from "./access-audit/index"
import type { AccessAuditor } from "./access-audit/index"
import { abortable } from "./inference/abortable"
import { onlyAgreed } from "./outside/agreed"
import { onlyFor } from "./inference/queue"
import type { InferenceQueue } from "./inference/queue"
import type { ModelClient } from "./inference/types"
import { createDigestService } from "./digest/service"
import type { DigestService } from "./digest/service"
import { scheduleIngestedDigests } from "./digest/ingest"
import { isOutgoingMail, ownerAddresses } from "./connectors/mail/sent"
import type { IndexedDocument } from "./index/ingest"
import { DEFAULT_SECTION_TOKENS } from "./digest/types"
import { secureDataDir, secureDataFiles } from "./data-perms"
import { coreLog, errorLabel } from "./log"
import { createBrokerClient } from "./parsers/broker-client"
import { createParser } from "./parsers/index"
import type { Parser } from "./parsers/index"
import {
  createGmailClient,
  createGmailEgressTransport,
  GMAIL_DEFAULTS,
  resolveGmailConfig,
  syncGmailWithHealth,
} from "./connectors/gmail/index"
import type { GmailClient } from "./connectors/gmail/client"
import type { GmailConfig } from "./connectors/gmail/config"
import {
  dailyRequests,
  healthAwareSyncRunner,
  macRetryAt,
} from "./connectors/health-aware-sync"
import { startSyncTimer } from "./connectors/sync-timer"
import {
  createConnectorHealthLogger,
  withHealthChangeLog,
} from "./connectors/health-log"
import type { ConnectorHealthReader } from "./connectors/health-aware-sync"
import { MAX_ACCOUNTS, createAccountRegistry } from "./connectors/accounts"
import { defaultEventCalendar } from "./connectors/apple/default-calendar"
import { parseAppleCalendarSelection } from "./connectors/apple-calendar/config"
import type { AppleCalendarSelection } from "./connectors/apple-calendar/config"
import {
  APPLE_CALENDAR_CONNECTOR,
  syncAppleCalendars,
} from "./connectors/apple-calendar/sync"
import type { AppleCalendarSyncOptions } from "./connectors/apple-calendar/sync"
import {
  createSyncStatusBoard,
  syncFailureReason,
  type SyncStatusRecorder,
} from "./connectors/sync-status"
import { recordedSync, syncOff } from "./connectors/sync-runs"
import { EntityRequiredError } from "./connectors/ingest-entity"
import type { IngestEntities } from "./connectors/ingest-entity"
import { THINGS_CONNECTOR, syncThingsTodos } from "./connectors/things/sync"
import {
  createDriveClient,
  createDriveTransport,
  DriveError,
} from "./connectors/drive/client"
import type { DriveClient } from "./connectors/drive/client"
import {
  DRIVE_CONNECTOR,
  driveCheckDue,
  syncDrive,
  waitingFiles,
} from "./connectors/drive/sync"
import type { KnownAccount } from "./connectors/accounts"
import { GMAIL_CONNECTOR } from "./connectors/gmail/routes"
import { CONNECTOR_NAME as PROTON_HEALTH_NAME } from "./connectors/proton/manifest"
import {
  CONNECTOR as PROTON_CONNECTOR,
  resolveConfig as resolveProtonConfig,
  syncProtonWithHealth,
} from "./connectors/proton/index"
import type { ProtonMailSource } from "./connectors/proton/index"
import { syncReplyObligations } from "./obligations/replies"
import { syncTextObligations } from "./obligations/texts"
import {
  BACKFILL_TICK_INTERVAL_MS,
  DEFAULT_BACKFILL_CONFIG,
  createExtractionBackfill,
  createExtractor,
  extractIngested,
  parseBackfillConfig,
  queuedModelClient,
} from "./extraction/index"
import type {
  ExtractionBackfillConfig,
  ExtractionResult,
  Extractor,
} from "./extraction/index"
import { writeQueueFor } from "./db/write-queue"
import {
  createCardBuilders,
  parseTriageOverrides,
  scanLedgerEvents,
  triageConfigFrom,
  triageTick,
} from "./triage/index"
import type { TriageOverrides } from "./triage/index"
import type { RepliesConfig } from "./obligations/replies"

// The data-plane process (ADR 0003). It owns eido-data.db, serves core's API on loopback, and
// reaches the gate only through the intent and audit clients on the gate's data-plane socket.
// Its environment is built from an allowlist, so no token, Keychain or OAuth variable and no
// path to the gate's control DB or control socket can be inherited: started with anything else
// in its environment, it re-runs itself with only the allowlisted variables. Start it with `pnpm --filter @eido/core start`.

/**
 * The only variables the data plane may see: data dir, gate socket, llama-server addresses, and
 * where core's API listens (loopback host, port, base path, extra Host headers to answer).
 * `EIDO_PROTON_USERNAME` is the Bridge account address, not a secret: the gate holds the password.
 */
export const DATA_PLANE_ENV = [
  "EIDO_DATA_DIR",
  "EIDO_GATE_SOCKET",
  "EIDO_LLAMA_HOST",
  "EIDO_LLAMA_PORT",
  "EIDO_LLAMA_SMALL_PORT",
  "EIDO_LLAMA_CHAT_TEMPLATE_KWARGS",
  "EIDO_CORE_HOST",
  "EIDO_CORE_PORT",
  "EIDO_CORE_BASE_PATH",
  "EIDO_CORE_ALLOWED_HOSTS",
  "EIDO_CORE_ROLE_PUBLIC_KEY",
  "EIDO_GMAIL_PROXY_URL",
  "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES",
  "EIDO_DIGEST_SECTION_TOKENS",
  "EIDO_REPLIES_CONFIG",
  "EIDO_TRIAGE_CONFIG",
  "EIDO_EXTRACTION_BACKFILL_CONFIG",
  "EIDO_PROTON_USERNAME",
  "EIDO_FILES_SYNC",
  "EIDO_DRIVE_PROXY_URL",
  "EIDO_DRIVE_CHECK_HOURS",
  "EIDO_THINGS_SYNC_MINUTES",
  "EIDO_SIMPLEFIN_PROXY_URL",
  "EIDO_SIMPLEFIN_MAX_RANGE_DAYS",
  "EIDO_SIMPLEFIN_SYNC_TIME",
  "EIDO_APPLE_CALENDARS",
  "EIDO_PARSER_SOCKET",
  "EIDO_ON_DEVICE_SOCKET",
  // Set by the updater alone (ADR 0029). They are listed because core re-runs itself with only
  // these names: a trial that lost its own would start live.
  "EIDO_TRIAL",
  "EIDO_RUNNING_COMMIT",
] as const

/**
 * Names the OS adds to every new process whatever environment it is given (macOS sets the text
 * encoding). They carry no credential; the allowlist check ignores them, or the re-exec would
 * never settle.
 */
export const OS_ADDED_ENV = ["__CF_USER_TEXT_ENCODING"] as const

/** Passed to the re-run process, which then never re-runs again. */
export const SCRUBBED_FLAG = "--env-scrubbed"

export const DATA_DB_FILE = "eido-data.db"
export const DATA_PLANE_LOG_FILE = "data-plane.log"

/** Where core's API listens unless EIDO_CORE_HOST and EIDO_CORE_PORT say otherwise. */
export const DEFAULT_CORE_HOST = "127.0.0.1"
export const DEFAULT_CORE_PORT = 8789
export const ASK_CONTEXT_BUDGET_TOKENS = 3000
export const ASK_REPLY_TOKENS = 512
/** How long a job waits for the small model on this Mac before the main one takes it. */
const SMALL_MODEL_TIMEOUT_MS = 65_000
/** Reply drafts (`POST /replies/draft`) core may propose per hour; past it the route answers busy. */
export const DRAFT_PROPOSALS_PER_HOUR = 30
/** Requests to `POST /proposals` core may answer per hour; past it the route answers busy. */
export const PROPOSALS_PER_HOUR = 30
/** Intents kept from one proposal request; the rest are dropped and counted. */
export const PROPOSAL_INTENTS_PER_REQUEST = 5
export const GMAIL_SYNC_INTERVAL_MS = 5 * 60_000
export const PROTON_SYNC_INTERVAL_MS = 5 * 60_000
export const APPLE_CALENDAR_SYNC_INTERVAL_MS = 5 * 60_000
/**
 * How often core looks whether a read of Things is due (the manifest's `intervalSeconds: 60`). When
 * none is, nothing is sent to Things: a read starts five scripts on the Mac and writes five audit rows.
 */
export const THINGS_TICK_INTERVAL_MS = 60_000
/** How often Things is read, unless `EIDO_THINGS_SYNC_MINUTES` says otherwise. */
export const DEFAULT_THINGS_SYNC_MINUTES = 10
/** A question, a request or a routine that reads, reads Things first when the last read is older than this. */
export const THINGS_FRESH_MS = 2 * 60_000
/** How long a question or a request waits for that read. It goes on after the answer has started. */
export const THINGS_ASK_WAIT_MS = 3000
/** How long a routine that reads, such as the morning brief, waits for that read. */
export const THINGS_ROUTINE_WAIT_MS = 30_000
/**
 * After a run that failed, Things is left alone for this many times as long as the run took, and at
 * most until the next read would be due. A failure that came at once is tried again at the next tick;
 * one that kept Things busy until a time limit is not repeated every minute.
 */
export const THINGS_REST_FACTOR = 5
/** The gate and its client end every read before this, so a run that took longer met a sleep. */
const THINGS_RUN_MAX_MS = 5 * 60_000
/** A longer gap between two ticks means the Mac slept, so Things is read at once. */
const THINGS_WAKE_GAP_MS = 3 * 60_000
export const MESSAGES_SYNC_INTERVAL_MS = 60_000
/** How long a background sync waits for the gate's connector health before the run fails. */
const SYNC_HEALTH_TIMEOUT_MS = 30_000
/**
 * How often core looks for Drive work: a check that is due, or files waiting to be read. With neither,
 * nothing is sent to Drive (ADR 0014, "Amendment: a quiet Drive").
 */
export const DRIVE_TICK_INTERVAL_MS = 60_000
/** How often Drive is asked what changed, unless `EIDO_DRIVE_CHECK_HOURS` says otherwise. */
export const DEFAULT_DRIVE_CHECK_HOURS = 24
/** A question to Ask checks Drive when the last check is older than this. */
export const DRIVE_ASK_CHECK_MS = 15 * 60_000
/** How long a question waits for that check. It goes on after the answer has started. */
export const DRIVE_ASK_WAIT_MS = 3000
/** After a check Drive refused, how long until the next one. */
export const DRIVE_RETRY_MS = 15 * 60_000
/** The most files one tick downloads, which spreads a first read of a large Drive out. */
export const DRIVE_READS_PER_TICK = 20
/** The share of the daily request budget that downloads never use, so checks always can. */
const DRIVE_BUDGET_RESERVE = 0.2
/** Drive is one Google account behind the gate's read client; its assignments name it by this ref. */
export const DRIVE_ACCOUNT_REF = "drive"
export const CONVERSATION_DIGEST_SWEEP_INTERVAL_MS = 60_000
/** How often core asks the gate about the inbox batches that wait or run. With none it asks nothing. */
export const CATCH_UP_TICK_INTERVAL_MS = 30_000
/** How often triage looks at the ledger, so a date that passes raises its due event. */
export const TRIAGE_TICK_INTERVAL_MS = 15 * 60_000

type Env = Readonly<Record<string, string | undefined>>

/** Start the periodic idle conversation compaction job and return its stop function. */
export function startConversationDigestTimer(
  sweep: () => Promise<void>
): () => void {
  const timer = setInterval(
    () => void sweep(),
    CONVERSATION_DIGEST_SWEEP_INTERVAL_MS
  )
  timer.unref()
  return () => clearInterval(timer)
}

/** The allowlisted, non-empty variables of `env`. */
export function dataPlaneEnv(env: Env): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of DATA_PLANE_ENV) {
    const value = env[name]
    if (value !== undefined && value !== "") picked[name] = value
  }
  return picked
}

/** Names in `env` outside the allowlist, sorted. Names only: values are never read. */
export function outsideAllowlist(env: Env): string[] {
  const allowed: readonly string[] = [...DATA_PLANE_ENV, ...OS_ADDED_ENV]
  return Object.keys(env)
    .filter((name) => !allowed.includes(name))
    .sort()
}

export type CoreApiConfig = {
  host: LoopbackHost
  port: number
  /** Empty, or the prefix routes are served under (`/api/core` when serve forwards it). */
  basePath: string
  /** Host headers answered besides the listen address, such as the one serve forwards. */
  allowedHosts: string[]
  /**
   * The web app's role-assertion public key (`EIDO_CORE_ROLE_PUBLIC_KEY`, base64 SPKI). Set when
   * Auth0 roles are in use: a signed role then lets a request in as well as the gate's session
   * does (ADR 0010).
   */
  rolePublicKey?: KeyObject
  /** Present only when a local llama-server host and port are configured. */
  modelBaseUrl?: string
  /**
   * The second, smaller llama-server (`EIDO_LLAMA_SMALL_PORT`, on the same loopback host). Unset
   * means every local job runs on the main model.
   */
  smallModelBaseUrl?: string
  /**
   * The pinned model's chat template kwargs (`EIDO_LLAMA_CHAT_TEMPLATE_KWARGS`, a JSON object),
   * sent as `chat_template_kwargs` on every `/apply-template` call, as the eval does for its
   * candidate. Absent when unset, which leaves request bodies unchanged.
   */
  chatTemplateKwargs?: Record<string, unknown>
  /** Gate egress proxy URL. Gmail sync is disabled when this is not configured. */
  gmailProxyUrl?: string
  /**
   * The Proton Bridge account (`EIDO_PROTON_USERNAME`), which is also the assistant's sending
   * address. Proton sync is disabled when this is not configured.
   */
  protonUsername?: string
  conversationDigestIdleTtlMinutes: number
  digest: { sectionTokens: number }
  replies?: Omit<RepliesConfig, "db">
  /** Overrides of the proactive card budget (`EIDO_TRIAGE_CONFIG`). */
  triage?: TriageOverrides
  /** The extraction backfill's pace, and whether it reads older documents (`EIDO_EXTRACTION_BACKFILL_CONFIG`). */
  extractionBackfill: ExtractionBackfillConfig
}

export type DataPlaneConfig = {
  dataDir: string
  dbPath: string
  logPath: string
  gateSocket: string
  api: CoreApiConfig
  filesSync?: boolean
  /** How often Things is read (`EIDO_THINGS_SYNC_MINUTES`). */
  thingsSyncMs: number
  /** SimpleFIN sync settings (#51); sync is off when `EIDO_SIMPLEFIN_PROXY_URL` is unset. */
  simplefin?: SimpleFinPlaneConfig
  /** Drive sync through the gate's egress proxy (#945); sync is off when `EIDO_DRIVE_PROXY_URL` is unset. */
  drive?: { proxyUrl: string; checkEveryMs: number }
  /** Apple calendars core reads through the gate (#751); sync is off when `EIDO_APPLE_CALENDARS` is unset. */
  appleCalendars?: AppleCalendarSelection
  /**
   * Eido Helper's inference socket (`EIDO_ON_DEVICE_SOCKET`, an absolute path). Unset, Apple's
   * model is never asked, whatever the access rules open to it.
   */
  onDeviceSocket?: string
  /** The gate's side of the owner's routines (ADR 0028). */
  routineGate?: RoutineGate
}

/** The helper's inference socket from `EIDO_ON_DEVICE_SOCKET`: absent when unset, else an absolute path. */
export function onDeviceSocketPath(env: Env): string | undefined {
  const socket = env["EIDO_ON_DEVICE_SOCKET"]
  if (socket === undefined) return undefined
  if (!isAbsolute(socket)) {
    throw new Error("EIDO_ON_DEVICE_SOCKET must be an absolute path")
  }
  return socket
}

function portOf(value: string, name = "EIDO_CORE_PORT"): number {
  const port = Number(value)
  if (!/^\d+$/.test(value) || port > 65535) {
    throw new Error(
      `${name} must be a port number, not ${JSON.stringify(value)}`
    )
  }
  return port
}

function llamaBaseUrl(host: string, value: string, name: string): string {
  const port = portOf(value, name)
  if (port === 0) throw new Error(`${name} must be between 1 and 65535`)
  const literal = host.includes(":") ? `[${host}]` : host
  return loopbackBaseUrl(`http://${literal}:${String(port)}`)
}

/** Core's API settings. A bind address other than 127.0.0.1 or ::1 throws. */
export function coreApiConfig(env: Env): CoreApiConfig {
  const modelHost = env["EIDO_LLAMA_HOST"]
  const modelPort = env["EIDO_LLAMA_PORT"]
  if (
    (modelHost === undefined || modelHost === "") !==
    (modelPort === undefined || modelPort === "")
  ) {
    throw new Error(
      "EIDO_LLAMA_HOST and EIDO_LLAMA_PORT must be configured together"
    )
  }
  const modelBaseUrl =
    modelHost && modelPort
      ? llamaBaseUrl(modelHost, modelPort, "EIDO_LLAMA_PORT")
      : undefined
  const smallPort = env["EIDO_LLAMA_SMALL_PORT"]
  if (smallPort && !modelHost)
    throw new Error("EIDO_LLAMA_SMALL_PORT needs EIDO_LLAMA_HOST")
  const smallModelBaseUrl =
    modelHost && smallPort
      ? llamaBaseUrl(modelHost, smallPort, "EIDO_LLAMA_SMALL_PORT")
      : undefined
  if (smallModelBaseUrl !== undefined && smallModelBaseUrl === modelBaseUrl)
    throw new Error("EIDO_LLAMA_SMALL_PORT must differ from EIDO_LLAMA_PORT")
  const chatTemplateKwargs = chatTemplateKwargsOf(
    env["EIDO_LLAMA_CHAT_TEMPLATE_KWARGS"]
  )
  const gmailProxyUrl = env["EIDO_GMAIL_PROXY_URL"]
  const configuredGmailProxyUrl =
    gmailProxyUrl === undefined || gmailProxyUrl === ""
      ? undefined
      : (() => {
          try {
            return loopbackBaseUrl(gmailProxyUrl)
          } catch {
            throw new Error("EIDO_GMAIL_PROXY_URL must be a loopback HTTP URL")
          }
        })()
  const protonUsername = env["EIDO_PROTON_USERNAME"]
  const configuredProtonUsername =
    protonUsername === undefined || protonUsername === ""
      ? undefined
      : (() => {
          try {
            return resolveProtonConfig({ username: protonUsername }).username
          } catch {
            throw new Error("EIDO_PROTON_USERNAME must be an address")
          }
        })()
  return {
    host: loopbackHost(env["EIDO_CORE_HOST"] || DEFAULT_CORE_HOST),
    port: portOf(env["EIDO_CORE_PORT"] || String(DEFAULT_CORE_PORT)),
    basePath: basePath(env["EIDO_CORE_BASE_PATH"] ?? ""),
    allowedHosts: (env["EIDO_CORE_ALLOWED_HOSTS"] ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== ""),
    ...(env["EIDO_CORE_ROLE_PUBLIC_KEY"]
      ? { rolePublicKey: rolePublicKey(env["EIDO_CORE_ROLE_PUBLIC_KEY"]) }
      : {}),
    conversationDigestIdleTtlMinutes: positiveInteger(
      env["EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES"] ??
        String(DEFAULT_DIGEST_IDLE_TTL_MINUTES),
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES"
    ),
    digest: {
      sectionTokens: positiveInteger(
        env["EIDO_DIGEST_SECTION_TOKENS"] ?? String(DEFAULT_SECTION_TOKENS),
        "EIDO_DIGEST_SECTION_TOKENS"
      ),
    },
    triage:
      env["EIDO_TRIAGE_CONFIG"] === undefined ||
      env["EIDO_TRIAGE_CONFIG"] === ""
        ? {}
        : parseTriageOverrides(env["EIDO_TRIAGE_CONFIG"]),
    extractionBackfill:
      env["EIDO_EXTRACTION_BACKFILL_CONFIG"] === undefined ||
      env["EIDO_EXTRACTION_BACKFILL_CONFIG"] === ""
        ? DEFAULT_BACKFILL_CONFIG
        : parseBackfillConfig(env["EIDO_EXTRACTION_BACKFILL_CONFIG"]),
    ...(env["EIDO_REPLIES_CONFIG"] === undefined ||
    env["EIDO_REPLIES_CONFIG"] === ""
      ? {}
      : { replies: parseRepliesConfig(env["EIDO_REPLIES_CONFIG"]) }),
    ...(modelBaseUrl === undefined ? {} : { modelBaseUrl }),
    ...(smallModelBaseUrl === undefined ? {} : { smallModelBaseUrl }),
    ...(chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs }),
    ...(configuredGmailProxyUrl === undefined
      ? {}
      : { gmailProxyUrl: configuredGmailProxyUrl }),
    ...(configuredProtonUsername === undefined
      ? {}
      : { protonUsername: configuredProtonUsername }),
  }
}

function chatTemplateKwargsOf(
  value: string | undefined
): Record<string, unknown> | undefined {
  if (value === undefined || value === "") return undefined
  const invalid = new Error(
    'EIDO_LLAMA_CHAT_TEMPLATE_KWARGS must be a JSON object, such as {"enable_thinking": false}'
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw invalid
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw invalid
  return parsed as Record<string, unknown>
}

/** Starting delays for reply tracking: replies owed after 2 days, waiting on after 5. */
const DEFAULT_REPLIES_OWED = { afterDays: 2 }
const DEFAULT_WAITING_ON = { afterDays: 5 }

/**
 * Reply tracking without `EIDO_REPLIES_CONFIG`: `me` is every address of a configured mail
 * account (Gmail and Proton Mail), with the default delays and no extra excluded senders (the
 * detector already skips bulk, list and no-reply mail). With no mail account there is no mail
 * to track and no owner address to tell a reply from a message, so it returns undefined.
 */
export function derivedRepliesConfig(
  accounts: readonly KnownAccount[]
): Omit<RepliesConfig, "db"> | undefined {
  const me = [
    ...new Set(
      accounts
        .filter(
          (account) =>
            (account.connector === GMAIL_CONNECTOR ||
              account.connector === PROTON_CONNECTOR) &&
            account.accountRef.includes("@")
        )
        .map((account) => account.accountRef)
    ),
  ]
  if (me.length === 0) return undefined
  return {
    me,
    repliesOwed: DEFAULT_REPLIES_OWED,
    waitingOn: DEFAULT_WAITING_ON,
    excludeSenders: [],
  }
}

function parseRepliesConfig(raw: string): Omit<RepliesConfig, "db"> {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("EIDO_REPLIES_CONFIG must be a JSON object")
  const read = (key: string): unknown => Reflect.get(parsed, key)
  const me = read("me")
  const repliesOwed = read("repliesOwed") ?? DEFAULT_REPLIES_OWED
  const waitingOn = read("waitingOn") ?? DEFAULT_WAITING_ON
  const excludeSenders = read("excludeSenders") ?? []
  const ownerEntityId = read("ownerEntityId")
  const days = (value: unknown): value is { afterDays: number } =>
    typeof value === "object" &&
    value !== null &&
    Number.isSafeInteger(Reflect.get(value, "afterDays")) &&
    Number(Reflect.get(value, "afterDays")) >= 0 &&
    Number(Reflect.get(value, "afterDays")) <= 3650
  if (
    !Array.isArray(me) ||
    !me.every(
      (address) => typeof address === "string" && address.includes("@")
    ) ||
    me.length === 0 ||
    !days(repliesOwed) ||
    !days(waitingOn) ||
    !Array.isArray(excludeSenders) ||
    !excludeSenders.every((pattern) => typeof pattern === "string") ||
    (ownerEntityId !== undefined && typeof ownerEntityId !== "string")
  ) {
    throw new Error(
      "EIDO_REPLIES_CONFIG requires me, repliesOwed.afterDays, waitingOn.afterDays, and excludeSenders"
    )
  }
  for (const pattern of excludeSenders) {
    try {
      new RegExp(pattern, "i")
    } catch {
      throw new Error(
        "EIDO_REPLIES_CONFIG excludeSenders contains an invalid regular expression"
      )
    }
  }
  return {
    me,
    ...(ownerEntityId === undefined ? {} : { ownerEntityId }),
    repliesOwed,
    waitingOn,
    excludeSenders,
  }
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`)
  }
  return parsed
}

function drivePlaneConfig(
  env: Env
): { proxyUrl: string; checkEveryMs: number } | undefined {
  const hours = positiveInteger(
    env["EIDO_DRIVE_CHECK_HOURS"] || String(DEFAULT_DRIVE_CHECK_HOURS),
    "EIDO_DRIVE_CHECK_HOURS"
  )
  const proxy = env["EIDO_DRIVE_PROXY_URL"] ?? ""
  if (proxy === "") return undefined
  try {
    return {
      proxyUrl: loopbackBaseUrl(proxy),
      checkEveryMs: hours * 60 * 60_000,
    }
  } catch {
    throw new Error("EIDO_DRIVE_PROXY_URL must be a loopback HTTP URL")
  }
}

export function dataPlaneConfig(env: Env): DataPlaneConfig {
  const dataDir = env["EIDO_DATA_DIR"] ?? ""
  const gateSocket = env["EIDO_GATE_SOCKET"] ?? ""
  const missing = [
    ...(dataDir === "" ? ["EIDO_DATA_DIR"] : []),
    ...(gateSocket === "" ? ["EIDO_GATE_SOCKET"] : []),
  ]
  if (missing.length > 0) {
    throw new Error(`the data plane needs ${missing.join(", ")}`)
  }
  const filesSync = env["EIDO_FILES_SYNC"]
  if (
    filesSync !== undefined &&
    filesSync !== "" &&
    filesSync !== "0" &&
    filesSync !== "1"
  )
    throw new Error("EIDO_FILES_SYNC must be 0 or 1")
  const simplefin = simplefinPlaneConfig(env)
  const drive = drivePlaneConfig(env)
  const appleCalendars = parseAppleCalendarSelection(
    env["EIDO_APPLE_CALENDARS"]
  )
  const onDeviceSocket = onDeviceSocketPath(env)
  const thingsMinutes = positiveInteger(
    env["EIDO_THINGS_SYNC_MINUTES"] || String(DEFAULT_THINGS_SYNC_MINUTES),
    "EIDO_THINGS_SYNC_MINUTES"
  )
  return {
    dataDir,
    dbPath: join(dataDir, DATA_DB_FILE),
    logPath: join(dataDir, DATA_PLANE_LOG_FILE),
    gateSocket,
    api: coreApiConfig(env),
    ...(filesSync === "1" ? { filesSync: true } : {}),
    thingsSyncMs: thingsMinutes * 60_000,
    ...(simplefin === undefined ? {} : { simplefin }),
    ...(drive === undefined ? {} : { drive }),
    ...(appleCalendars === undefined ? {} : { appleCalendars }),
    ...(onDeviceSocket === undefined ? {} : { onDeviceSocket }),
  }
}

export type DataPlane = {
  db: DatabaseSync
  conversation?: ConversationStore
  /** What the owner told eido about how they like things. Absent while the ledger is pending. */
  memories?: MemoryStore
  conversationIndex: DatabaseSync
  gate: IntentClient
  /** The gate's settings view, tool limits and tool-call audit, for the Ask panel's settings mode (ADR 0015). */
  settings: SettingsClient
  /** The signed allowed folders, for the settings tools. */
  fileRoots: FileRootsReader
  /** Asks an AI outside eido where the access rules say so; unset without a local model. */
  outside?: AskOutside
  /** What `GET /ask/readers` says: whether Eido Helper is set up to ask Apple's model. */
  askReaders: CoreApiAskReaders
  /** The owner profile and entities; each entity or assignment change is audited by the gate. */
  profile: ProfileStore
  files: FilesFacade
  /** Local obligation state changes (#104); each is audited by the gate. */
  obligations: ObligationStateStore
  /** Sensitive reads and local AI uses (#322); each is audited by the gate. */
  accessAudit: AccessAuditor
  log: Logger
  /** Waits for the profile store's queued calls to settle, then closes eido-data.db. */
  close: () => Promise<void>
  stopGmailSync: () => void
  stopProtonSync: () => void
  /**
   * Reads Drive and Things before a question or a request is answered, when their last read is not
   * recent, for a bounded time.
   */
  freshen: () => Promise<void>
  /** Opens the confirm card for a deferred extraction line (#852), proposing it through the gate. */
  confirmCard: ConfirmCardResolver
  /** The gate's connector health, with core's SimpleFIN messages (accounts needing an entity) and next sync. */
  connectorHealth: IntentClient["getConnectorHealth"]
  /** A SimpleFIN sync on request (#546); absent when SimpleFIN sync is off. */
  syncSimpleFin?: SimpleFinSyncer
  /** SimpleFIN accounts and their entities (#545); absent when SimpleFIN sync is off. */
  simplefinAccounts?: SimpleFinAccountsDeps
  /** Accounts the configured connectors have reported: Proton's at startup, Gmail's per run. */
  connectorAccounts: () => readonly KnownAccount[]
  /** Who the owner is in mail, and which senders never count as people (#1425). */
  mailOwner: () => MailOwner
  /** The whole inbox in groups, to clear in approved batches; absent while the ledger waits. */
  catchUp?: EmailCatchUp
  /** Each connector's last sync outcome since core started (#1249). */
  connectorSyncStatus: () => CoreApiConnectorSyncStatus["connectors"]
  /**
   * The Helper read client and the calendars the owner exposed, set when the Apple connector is
   * configured (`EIDO_APPLE_CALENDARS`). `POST /proposals` offers the Apple create kinds only
   * when it is set.
   */
  apple?: ProposalRouteDeps["apple"]
  /** The Things read client: `POST /proposals` reads the projects and areas a new to-do may go in. */
  things: NonNullable<ProposalRouteDeps["things"]>
  getInferenceQueue: () => Promise<InferenceQueue>
  /** The owner's routines (ADR 0028); absent while the ledger waits for a default entity. */
  routines?: Routines
  /** What a party would get of a text the owner typed (ADR 0023); absent without a local model. */
  tryAccess?: NonNullable<ApiDeps["tryAccess"]>
  /** The model-backed digest service; Ask reads thread digests through it. */
  getDigestService: () => Promise<DigestService>
  getModelContextTokens: () => number
  /** Schedule digests for documents committed by a connector batch. */
  scheduleIngestedDocuments: (documents: readonly IndexedDocument[]) => void
  /** Schedule deterministic reply lifecycle detection after a committed sync batch. */
  scheduleReplyObligations: () => void
  /** File uploads (#1302): stored, parsed in the sandbox and indexed locally; absent with no parser. */
  uploads?: UploadsDeps
}

type GmailSyncRuntime = {
  db: DatabaseSync
  gate: ConnectorHealthReader
  profile: ProfileStore
  client: GmailClient
  parser?: Parser
  config?: GmailConfig
  onIngested?: (documents: readonly IndexedDocument[]) => void
  onBatchCommitted?: () => void
  /** Called with the account address each run reads from Gmail's profile. */
  onAccount?: (accountRef: string) => void
  syncStatus?: SyncStatusRecorder
  log: DataPlane["log"]
}

/** A Gmail runtime must always have a sandboxed document parser. */
export function createGmailSyncRuntime(
  input: Omit<GmailSyncRuntime, "config"> & { config?: GmailConfig }
): () => Promise<void> {
  if (input.parser === undefined) {
    throw new Error(
      "Gmail sync requires a configured sandboxed document parser"
    )
  }
  const config = resolveGmailConfig(input.config ?? GMAIL_DEFAULTS)
  let running: Promise<void> | undefined
  return async () => {
    if (running !== undefined) return running
    running = (async () => {
      try {
        const account = await input.client.getProfile()
        if (account.emailAddress === undefined || account.emailAddress === "") {
          throw new Error("Gmail profile did not provide an account address")
        }
        input.onAccount?.(account.emailAddress)
        const run = await syncGmailWithHealth(
          input.gate,
          input.db,
          input.client,
          config,
          { accountRef: account.emailAddress, entities: input.profile },
          {
            parser: input.parser,
            onIngested: input.onIngested,
            onBatchCommitted: input.onBatchCommitted,
          }
        )
        if (run.status === "synced") input.syncStatus?.synced(GMAIL_CONNECTOR)
        else input.syncStatus?.idle(GMAIL_CONNECTOR)
      } catch (error) {
        input.syncStatus?.failed(GMAIL_CONNECTOR, error)
        input.log("gmail_sync_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      } finally {
        running = undefined
      }
    })()
    return running
  }
}

type ProtonSyncRuntime = {
  db: DatabaseSync
  gate: ConnectorHealthReader
  profile: ProfileStore
  source: ProtonMailSource
  /** The Bridge account; every folder it mirrors is ingested under it. */
  username: string
  /** Reads PDF attachments. Without it a PDF is indexed with no text. */
  parser?: Parser
  onIngested?: (documents: readonly IndexedDocument[]) => void
  onBatchCommitted?: () => void
  syncStatus?: SyncStatusRecorder
  log: DataPlane["log"]
}

/**
 * One Proton sync run at a time over the configured folders. The gate's connector health decides
 * whether a run may try the source; a failure is logged and the next tick tries again.
 */
export function createProtonSyncRuntime(
  input: ProtonSyncRuntime
): () => Promise<void> {
  const config = resolveProtonConfig({ username: input.username })
  let running: Promise<void> | undefined
  return async () => {
    if (running !== undefined) return running
    running = (async () => {
      try {
        const run = await syncProtonWithHealth(
          input.gate,
          input.db,
          input.source,
          config,
          input.profile,
          { parser: input.parser, onIngested: input.onIngested }
        )
        if (run.status === "synced") {
          input.syncStatus?.synced(PROTON_HEALTH_NAME)
          input.onBatchCommitted?.()
        } else input.syncStatus?.idle(PROTON_HEALTH_NAME)
      } catch (error) {
        input.syncStatus?.failed(PROTON_HEALTH_NAME, error)
        input.log("proton_sync_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      } finally {
        running = undefined
      }
    })()
    return running
  }
}

/** The accounts card's label for an Apple calendar account: the connector and the calendar's title. */
export function appleCalendarLabel(title: string): string {
  return title.trim() === ""
    ? "Apple Calendar"
    : `Apple Calendar: ${title.trim()}`.slice(0, 100)
}

type AppleCalendarSyncRuntime = Omit<AppleCalendarSyncOptions, "onCalendar"> & {
  gate: ConnectorHealthReader
  /** Called with each enabled calendar the Helper lists, so the accounts card can assign it. */
  onCalendar?: AppleCalendarSyncOptions["onCalendar"]
  onBatchCommitted?: () => void
  syncStatus?: SyncStatusRecorder
  log: DataPlane["log"]
}

/**
 * One Apple calendar sync run at a time over the enabled calendars. The gate's connector health
 * decides whether a run may read the Helper. Only ids and counts are logged, never titles.
 */
export function createAppleCalendarSyncRuntime(
  input: AppleCalendarSyncRuntime
): () => Promise<void> {
  const { gate, log, onBatchCommitted, syncStatus, ...options } = input
  let running: Promise<void> | undefined
  return async () => {
    if (running !== undefined) return running
    running = (async () => {
      try {
        const run = await healthAwareSyncRunner(gate)(
          APPLE_CALENDAR_CONNECTOR,
          () =>
            recordedSync(
              options.db,
              APPLE_CALENDAR_CONNECTOR,
              () => syncAppleCalendars(options),
              ({ calendars }) =>
                calendars.every(({ status }) => status !== "failed")
            ),
          () => syncOff(options.db, APPLE_CALENDAR_CONNECTOR)
        )
        if (run.status === "skipped")
          return syncStatus?.idle(APPLE_CALENDAR_CONNECTOR)
        const failure = run.result.calendars.find(
          (calendar) => calendar.status === "failed"
        )
        if (failure === undefined) syncStatus?.synced(APPLE_CALENDAR_CONNECTOR)
        else
          syncStatus?.failed(
            APPLE_CALENDAR_CONNECTOR,
            failure.reason === "entity_required"
              ? new EntityRequiredError(APPLE_CALENDAR_CONNECTOR)
              : failure.reason
          )
        for (const calendar of run.result.calendars) {
          if (calendar.status === "synced")
            log("apple_calendar_synced", {
              calendar: calendar.calendarId,
              fetched: String(calendar.fetched),
              ingested: String(calendar.ingested),
              retired: String(calendar.retired),
              skipped: String(calendar.skipped),
              dropped: String(calendar.dropped),
            })
          else if (calendar.status === "failed")
            log("apple_calendar_sync_failed", {
              calendar: calendar.calendarId,
              reason: calendar.reason,
            })
          else {
            log("apple_calendar_sync_failed", {
              calendar: calendar.calendarId,
              reason: "calendar_not_listed",
              ...(calendar.missedRuns > 0
                ? { missedRuns: String(calendar.missedRuns) }
                : {}),
            })
            if (calendar.retired > 0)
              log("apple_calendar_retired", {
                calendar: calendar.calendarId,
                reason: "calendar_not_listed",
                retired: String(calendar.retired),
              })
          }
        }
        for (const calendar of run.result.disabled)
          log("apple_calendar_retired", {
            calendar: calendar.calendarId,
            reason: "calendar_disabled",
            retired: String(calendar.retired),
          })
        // Most runs find every event as it was, and then no reply or due date can have changed.
        const { calendars, disabled } = run.result
        if (
          calendars.some(
            (c) =>
              (c.status === "synced" && c.ingested > 0) ||
              (c.status !== "failed" && c.retired > 0)
          ) ||
          disabled.some((c) => c.retired > 0)
        )
          onBatchCommitted?.()
      } catch (error) {
        syncStatus?.failed(APPLE_CALENDAR_CONNECTOR, error)
        log("apple_calendar_sync_failed", { reason: "run_failed" })
      } finally {
        running = undefined
      }
    })()
    return running
  }
}

type ThingsSyncRuntime = {
  db: DatabaseSync
  gate: ConnectorHealthReader
  client: ThingsClient
  entities: IngestEntities
  /** How old the last read may be before a tick reads Things again. */
  readEveryMs: number
  onBatchCommitted?: () => void
  syncStatus?: SyncStatusRecorder
  log: DataPlane["log"]
  now?: () => number
}

export type ThingsSync = {
  /** One tick: a read when it is due, or when the Mac has slept since the last tick. */
  tick: () => Promise<void>
  /**
   * A read now when the last is older than `THINGS_FRESH_MS`. Resolves when it ends or after
   * `waitMs`, whichever is first; the read itself goes on.
   */
  freshen: (waitMs: number) => Promise<void>
  /** Resolves once no run is in progress. */
  idle: () => Promise<void>
}

/** Resolves when `work` settles or after `waitMs`, whichever is first. */
async function waitAtMost(work: Promise<void>, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs)
    }),
  ])
  clearTimeout(timer)
}

/**
 * One Things to-do sync run at a time. The gate's connector health decides whether a run may read
 * Things: while the connector is open, disabled or waiting for its probe (the session bridge is
 * down, Automation was denied), the run is skipped without a request. A failure logs a fixed
 * reason, never the error text. Only a finished read counts as one, so after a skipped run the next
 * tick tries again, and so it does after a failed one once Things had its rest (`THINGS_REST_FACTOR`).
 */
export function createThingsSyncRuntime(input: ThingsSyncRuntime): ThingsSync {
  const { gate, log, onBatchCommitted, syncStatus, readEveryMs, ...options } =
    input
  const now = input.now ?? Date.now
  let running: Promise<void> | undefined
  let readAt: number | undefined
  let tickAt: number | undefined
  let restUntil = 0
  const due = (ms: number): boolean =>
    now() >= restUntil && (readAt === undefined || now() - readAt >= ms)
  const restAfter = (took: number): void => {
    if (took <= THINGS_RUN_MAX_MS)
      restUntil = now() + Math.min(took * THINGS_REST_FACTOR, readEveryMs)
  }
  const read = (): Promise<void> => {
    running ??= (async () => {
      const startedAt = now()
      try {
        const run = await healthAwareSyncRunner(gate)(
          THINGS_CONNECTOR,
          () =>
            recordedSync(options.db, THINGS_CONNECTOR, () =>
              syncThingsTodos(options)
            ),
          () => syncOff(options.db, THINGS_CONNECTOR)
        )
        if (run.status === "skipped") return syncStatus?.idle(THINGS_CONNECTOR)
        readAt = startedAt
        syncStatus?.synced(THINGS_CONNECTOR)
        const { itemsIngested, itemsRetired, lookupFailed } = run.result
        if (lookupFailed) log("things_lookup_failed")
        if (itemsIngested === 0 && itemsRetired === 0) return
        log("things_synced", {
          fetched: String(run.result.itemsFetched),
          ingested: String(itemsIngested),
          obligations: String(run.result.obligationsCreated),
          retired: String(itemsRetired),
        })
        onBatchCommitted?.()
      } catch (error) {
        // Without an entity every list was read; the owner's pick is what the next run waits for.
        if (syncFailureReason(error) !== "entity_required")
          restAfter(now() - startedAt)
        syncStatus?.failed(THINGS_CONNECTOR, error)
        log("things_sync_failed", { reason: syncFailureReason(error) })
      } finally {
        running = undefined
      }
    })()
    return running
  }
  return {
    tick: async () => {
      if (tickAt !== undefined && now() - tickAt > THINGS_WAKE_GAP_MS) {
        readAt = undefined
        restUntil = 0
      }
      tickAt = now()
      if (due(readEveryMs)) await read()
    },
    freshen: async (waitMs) => {
      if (due(THINGS_FRESH_MS)) await waitAtMost(read(), waitMs)
    },
    idle: async () => {
      await running
    },
  }
}

type DriveSyncOptions = {
  db: DatabaseSync
  gate: ConnectorHealthReader
  client: DriveClient
  entities: IngestEntities
  /** How old the last check may be before Drive is asked again. */
  checkEveryMs: number
  onIngested?: (documents: readonly IndexedDocument[]) => void
  syncStatus?: SyncStatusRecorder
  log: DataPlane["log"]
  now?: () => number
}

export type DriveSyncRuntime = {
  /** One tick: a check when it is due, and a few of the files that wait to be read. */
  tick: () => Promise<void>
  /**
   * A check now when the last is older than `DRIVE_ASK_CHECK_MS`. Resolves when it ends or after
   * `waitMs`, whichever is first; the check itself goes on.
   */
  freshen: (waitMs: number) => Promise<void>
  /** Resolves once no run is in progress. */
  idle: () => Promise<void>
}

/** The files a tick may download: none once downloads have used their share of the day's requests. */
function driveReadsAllowed(
  today: { used: number; limit: number } | undefined
): number {
  if (today === undefined) return DRIVE_READS_PER_TICK
  const reserve = Math.ceil(today.limit * DRIVE_BUDGET_RESERVE)
  return Math.min(
    DRIVE_READS_PER_TICK,
    Math.max(0, today.limit - reserve - today.used)
  )
}

/**
 * One Drive sync run at a time. The gate's connector health decides whether a run may read Drive:
 * while the connector is open (a revoked grant, an unreachable proxy) the run is skipped until
 * its retry deadline. Downloads stop at their share of the gate's daily request budget (ADR 0014),
 * so checks go on; if the budget is spent all the same, a run is deferred without a request. Both
 * are logged once a day. A failure logs a fixed reason, never the error text, and Drive is left
 * alone for `DRIVE_RETRY_MS`.
 */
export function createDriveSyncRuntime(
  input: DriveSyncOptions
): DriveSyncRuntime {
  const { gate, log, entities, syncStatus, checkEveryMs, ...options } = input
  const now = input.now ?? Date.now
  let running: Promise<void> | undefined
  let deferred = false
  let retryAt = 0
  const defer = (fields: Record<string, string>): void => {
    if (!deferred) log("drive_sync_deferred", fields)
    deferred = true
  }
  const run = async (everyMs: number): Promise<void> => {
    if (now() < retryAt) return
    try {
      const today = await dailyRequests(gate, DRIVE_CONNECTOR)
      if (today !== undefined && today.used >= today.limit)
        return defer({ reason: "daily_limit" })
      const maxReads = driveReadsAllowed(today)
      const outcome = await healthAwareSyncRunner(gate)(
        DRIVE_CONNECTOR,
        () =>
          syncDrive({
            ...options,
            account: { accountRef: DRIVE_ACCOUNT_REF, entities },
            checkEveryMs: everyMs,
            maxReads,
          }),
        () => syncOff(options.db, DRIVE_CONNECTOR)
      )
      if (outcome.status === "skipped") return syncStatus?.idle(DRIVE_CONNECTOR)
      const { checked, inserted, failed, waiting } = outcome.result
      if (checked || inserted > 0) syncStatus?.synced(DRIVE_CONNECTOR)
      if (inserted > 0 || failed > 0)
        log("drive_synced", {
          inserted: String(inserted),
          failed: String(failed),
          waiting: String(waiting),
        })
      if (maxReads === 0 && waiting > 0)
        defer({ reason: "daily_share", waiting: String(waiting) })
      else if (maxReads > 0) deferred = false
    } catch (error) {
      if (error instanceof DriveError && error.code === "daily_limit")
        return defer({ reason: "daily_limit" })
      // The gate starting up or a missing entity sent nothing to Drive, so the next tick may try.
      if (error instanceof DriveError && error.code !== "gate_unavailable")
        retryAt = now() + DRIVE_RETRY_MS
      syncStatus?.failed(DRIVE_CONNECTOR, error)
      log("drive_sync_failed", {
        reason:
          error instanceof DriveError ? error.code : syncFailureReason(error),
      })
    }
  }
  const start = (everyMs: number): Promise<void> => {
    running ??= run(everyMs).finally(() => {
      running = undefined
    })
    return running
  }
  return {
    tick: () => start(checkEveryMs),
    freshen: async (waitMs) => {
      const everyMs = Math.min(checkEveryMs, DRIVE_ASK_CHECK_MS)
      try {
        if (!driveCheckDue(input.db, everyMs, now())) return
      } catch {
        // An unreadable cursor is the next tick's to report; the question goes on.
        return
      }
      await waitAtMost(start(everyMs), waitMs)
    },
    idle: async () => {
      await running
    },
  }
}

/** How long core waits to try again when the first entity could not be created. */
export const FIRST_ENTITY_RETRY_INTERVAL_MS = 60_000

/** SimpleFIN reads four times a day, or once at a time the owner set. */
const SIMPLEFIN_LONGEST_WAIT_MS = 24 * 60 * 60_000

/** How often core asks which Proton Drive folders are signed; each is listed far less often. */
const PROTON_DRIVE_TICK_INTERVAL_MS = 5 * 60_000

function gmailParser(
  dataDir: string | undefined,
  parserSocket: string | undefined
): Parser {
  if (dataDir === undefined || dataDir === "") {
    throw new Error("Gmail sync requires EIDO_DATA_DIR to configure its parser")
  }
  if (parserSocket === undefined || parserSocket === "") {
    return createParser({ dataDir })
  }
  if (!isAbsolute(parserSocket)) {
    throw new Error("EIDO_PARSER_SOCKET must be an absolute path")
  }
  // Under the plane split every parse goes to the parser broker; none runs in a child of core.
  return createParser({
    dataDir,
    broker: createBrokerClient({ socketPath: parserSocket }),
  })
}

/**
 * The plane's parser: none only on Windows without Gmail, where the sandbox cannot run. With
 * `parserSocket` (EIDO_PARSER_SOCKET) the parser sends its work to the broker there; without it,
 * parses run in a sandboxed child of this process.
 */
export function dataPlaneParser(
  dataDir: string | undefined,
  gmailProxyUrl: string | undefined,
  platform: NodeJS.Platform = process.platform,
  parserSocket?: string
): Parser | undefined {
  return gmailProxyUrl === undefined && platform === "win32"
    ? undefined
    : gmailParser(dataDir, parserSocket)
}

/**
 * The inference queue over the models on this Mac, the only ones a job can reach (ADR 0012). The
 * small one, when there is one, takes its kinds of job (`SMALL_MODEL_KINDS`), and is connected by
 * the first of them, so it can be down without the main one noticing. The main model unset means
 * no queue: the small model does not replace it.
 */
function createModelQueueProvider(
  { modelBaseUrl, smallModelBaseUrl, chatTemplateKwargs }: CoreApiConfig,
  log: DataPlane["log"]
): {
  getQueue: () => Promise<InferenceQueue>
  /** Whether the local model can be used; undefined before anything asked for it. */
  health: () => CheckCode<"model.use"> | undefined
  /** The same queue, but every job runs on the main model, whose judgements the rules rest on. */
  getMainQueue: () => Promise<InferenceQueue>
  getModelId: () => Promise<string>
  getContextTokens: () => number
} {
  let queuePromise:
    Promise<{ queue: InferenceQueue; main: ModelClient }> | undefined
  let modelIdPromise: Promise<string> | undefined
  let modelContextTokens = 0
  let failingSince: number | undefined
  const connect = async (): Promise<{
    queue: InferenceQueue
    main: ModelClient
  }> => {
    if (modelBaseUrl === undefined)
      throw new Error("local model is not configured")
    if (queuePromise === undefined) {
      queuePromise = (async () => {
        try {
          const contextTokens = await readContextTokens(modelBaseUrl)
          const client = await connectModelClient({
            baseUrl: modelBaseUrl,
            contextTokens,
            maxReplyTokens: ASK_REPLY_TOKENS,
            ...(chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs }),
          })
          modelContextTokens = contextTokens
          const models =
            smallModelBaseUrl === undefined
              ? client
              : pairModels({
                  main: client,
                  // Its own launcher gives it its template settings; the ones here are the main
                  // model's.
                  small: createSmallModelClient({
                    baseUrl: smallModelBaseUrl,
                    maxReplyTokens: ASK_REPLY_TOKENS,
                  }),
                  timeoutMs: SMALL_MODEL_TIMEOUT_MS,
                  log,
                })
          const queue = createInferenceQueue(models, { log })
          failingSince = undefined
          return { queue, main: client }
        } catch (error) {
          failingSince ??= Date.now()
          queuePromise = undefined
          throw error
        }
      })()
    }
    return queuePromise
  }
  const getModelId = async (): Promise<string> => {
    if (modelBaseUrl === undefined)
      throw new Error("local model is not configured")
    if (modelIdPromise === undefined) {
      modelIdPromise = readModelId(modelBaseUrl).catch((error: unknown) => {
        modelIdPromise = undefined
        throw error
      })
    }
    return modelIdPromise
  }
  return {
    getQueue: async () => (await connect()).queue,
    getMainQueue: async () => {
      const { queue, main } = await connect()
      return onlyFor(queue, main)
    },
    getModelId,
    getContextTokens: () => modelContextTokens,
    health: () =>
      modelCode({
        configured: modelBaseUrl !== undefined,
        connected: modelContextTokens > 0,
        failingForMs:
          failingSince === undefined ? undefined : Date.now() - failingSince,
      }),
  }
}

/**
 * Opens eido-data.db with the ledger schema (`openDataDb`), passing the default entity stored in
 * the file so documents stored before the ledger get it. When such documents exist and no default
 * entity is set, the ledger cannot be applied yet: the file is opened at the index schema alone and
 * `ledger_pending` is logged, so the profile API still serves and the next start applies the
 * ledger once a default entity is set.
 */
export function openDataPlaneDb(
  path: string,
  log: DataPlane["log"]
): DatabaseSync {
  const index = openIndex(path, assertKnownLedger)
  let defaultEntityId: string | null
  try {
    defaultEntityId = readDefaultEntityId(index)
  } finally {
    index.close()
  }
  try {
    return openDataDb(path, defaultEntityId === null ? {} : { defaultEntityId })
  } catch (error) {
    if (
      !(error instanceof LedgerError) ||
      error.code !== "default_entity_required"
    )
      throw error
    log("ledger_pending", { reason: error.code })
    return openIndex(path)
  }
}

/**
 * Opens eido-data.db, the gate clients and the profile store, whose audit sink is the gate's
 * POST /audit, and logs the configuration and variable names.
 */
export function runDataPlane(config: DataPlaneConfig, env: Env): DataPlane {
  // The files connector reads PDFs through the same parser (a sandboxed child, or the broker when
  // EIDO_PARSER_SOCKET is set). The sandbox's private scratch is unsupported on Windows, so
  // without Gmail there the plane starts with no parser and the files connector parses PDFs in
  // process.
  const parser = dataPlaneParser(
    config.dataDir,
    config.api.gmailProxyUrl,
    process.platform,
    env["EIDO_PARSER_SOCKET"]
  )
  secureDataDir(config.dataDir)
  const conversationIndexPath = join(
    dirname(config.dbPath),
    "conversation-index.db"
  )
  secureDataFiles([config.dbPath, conversationIndexPath, config.logPath])
  const log = coreLog(config.logPath)
  const inferenceClient = createInferenceClient({
    socketPath: config.gateSocket,
  })
  const fileClient = createFileClient({ socketPath: config.gateSocket })
  const model = createModelQueueProvider(config.api, log)
  const db = openDataPlaneDb(config.dbPath, log)
  const conversationIndex = openConversationIndex(conversationIndexPath)
  secureDataFiles([config.dbPath, conversationIndexPath])
  const conversationTables = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_turns'"
    )
    .get()
  const conversation =
    conversationTables === undefined
      ? undefined
      : createConversationStore({ db, index: conversationIndex })
  const intentClient = createIntentClient({ socketPath: config.gateSocket })
  // Every read of the gate's connector health, by a sync or the API, reports a change to the log.
  const observeHealth = createConnectorHealthLogger(log)
  const gate = {
    ...intentClient,
    getConnectorHealth: withHealthChangeLog(
      intentClient.getConnectorHealth,
      observeHealth
    ),
  }
  // Nobody waits on a background sync, so its health read outlasts a slow answer from a busy Mac.
  const syncGate: ConnectorHealthReader = {
    getConnectorHealth: withHealthChangeLog(
      createIntentClient({
        socketPath: config.gateSocket,
        timeoutMs: SYNC_HEALTH_TIMEOUT_MS,
      }).getConnectorHealth,
      observeHealth
    ),
  }
  const audit = createAuditClient({ socketPath: config.gateSocket })
  const profile = createProfileStore(db, { audit: audit.record })
  const files = createFilesFacade({
    db,
    parser,
    intents: gate,
    files: fileClient,
    entityId: async () => (await profile.getDefaultEntityId()) ?? undefined,
  })
  const obligations = createObligationStateStore(db, { audit: audit.record })
  const accessAudit = createAccessAuditor({ audit: audit.record })
  let digestService: DigestService | undefined
  let digestServicePromise: Promise<DigestService> | undefined
  const getDigestService = async (): Promise<DigestService> => {
    if (digestServicePromise === undefined) {
      digestServicePromise = Promise.all([model.getQueue(), model.getModelId()])
        .then(([queue, modelId]) => {
          digestService = createDigestService({
            db,
            queue,
            modelId,
            config: { sectionTokens: config.api.digest.sectionTokens },
            onError: (error) =>
              log("digest_build_failed", {
                reason:
                  error instanceof Error ? error.message : "unknown error",
              }),
          })
          return digestService
        })
        .catch((error: unknown) => {
          digestServicePromise = undefined
          throw error
        })
    }
    return digestServicePromise
  }
  let digestScheduling = Promise.resolve()
  const accounts = createAccountRegistry()
  const syncStatus = createSyncStatusBoard()
  const addAccount = (account: KnownAccount): void => {
    if (!accounts.add(account)) {
      log("account_list_full", {
        connector: account.connector,
        limit: String(MAX_ACCOUNTS),
      })
    }
  }
  /** The owner's addresses: the replies override, else the configured mail accounts. */
  const ownAccounts = (): readonly string[] =>
    (config.api.replies ?? derivedRepliesConfig(accounts.list()))?.me ?? []
  const mailOwner = (): MailOwner => ({
    addresses: ownAccounts(),
    excludeSenders: config.api.replies?.excludeSenders ?? [],
  })
  let replyScheduling = Promise.resolve()
  const scheduleReplies = (): void => {
    // The env is an override; otherwise the owner's addresses are the configured mail accounts.
    const repliesConfig =
      config.api.replies ?? derivedRepliesConfig(accounts.list())
    replyScheduling = replyScheduling.then(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      await syncOwedTexts(repliesConfig?.excludeSenders ?? [])
      if (repliesConfig !== undefined) await syncOwedMail(repliesConfig)
      replyPreparer?.schedule()
    })
  }
  // Texts need no mail account: the conversations on the signed list are the owner's own.
  const syncOwedTexts = async (
    excludeSenders: readonly string[]
  ): Promise<void> => {
    if (!hasEvents) return
    try {
      const ownerName = (await profile.getProfile())?.displayName ?? ""
      const timezone = await ownersTimezone(profile)
      const result = await writeQueueFor(db).run(() =>
        syncTextObligations(new Date(), {
          db,
          ownerName,
          excludeSenders,
          timezone,
        })
      )
      if (result.created + result.resolved + result.dismissed > 0)
        log("text_obligations_synced", {
          created: String(result.created),
          resolved: String(result.resolved),
          dismissed: String(result.dismissed),
        })
    } catch (error) {
      log("text_obligations_sync_failed", {
        reason: error instanceof Error ? error.message : "unknown error",
      })
    }
  }
  const syncOwedMail = async (
    repliesConfig: Omit<RepliesConfig, "db">
  ): Promise<void> => {
    try {
      const timezone = await ownersTimezone(profile)
      const result = await writeQueueFor(db).run(() =>
        syncReplyObligations(new Date(), { ...repliesConfig, db, timezone })
      )
      if (result.created + result.resolved + result.dismissed > 0)
        log("reply_obligations_synced", {
          created: String(result.created),
          resolved: String(result.resolved),
          dismissed: String(result.dismissed),
        })
    } catch (error) {
      log("reply_obligations_sync_failed", {
        reason: error instanceof Error ? error.message : "unknown error",
      })
    }
  }
  // Only ledger-backed confirmation and due-date cards are proposed; other kinds reach the brief.
  let triageScheduling = Promise.resolve()
  const { appleCalendars } = config
  const eventCalendar =
    appleCalendars === undefined
      ? () => Promise.resolve(undefined)
      : () =>
          defaultEventCalendar(db, {
            client: createAppleClient({ socketPath: config.gateSocket }),
            selection: appleCalendars,
          })
  // A file still at the index schema (`ledger_pending`) has no events table to read or write.
  const hasEvents =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'"
      )
      .get() !== undefined
  const scheduleTriage = (): void => {
    if (!hasEvents) return
    const afterReplies = replyScheduling
    triageScheduling = triageScheduling.then(async () => {
      await afterReplies
      try {
        const cfg = triageConfigFrom(
          config.api.triage ?? {},
          await ownersTimezone(profile)
        )
        const now = new Date()
        const { emitted } = await scanLedgerEvents(db, now, cfg)
        const result = await triageTick(
          { db, gate, cards: createCardBuilders(db, now, cfg, eventCalendar) },
          now,
          cfg
        )
        if (emitted > 0 || result.cards + result.digest + result.ledger > 0)
          log("triage_ticked", {
            emitted: String(emitted),
            cards: String(result.cards),
            digest: String(result.digest),
            ledger: String(result.ledger),
          })
      } catch (error) {
        log("triage_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      }
    })
  }
  // Replies are prepared by the main local model, behind every other lane.
  const hasPreparations =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reply_preparations'"
      )
      .get() !== undefined
  // A ledger that waits for a default entity has not been moved on to the routines' tables yet.
  const hasRoutines =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'routine_runs'"
      )
      .get() !== undefined
  const memories =
    conversation === undefined
      ? undefined
      : createMemoryStore({
          db,
          conversations: conversation,
          log,
          onChange: async () => {
            if (hasRoutines)
              try {
                await dropStaleAnswers(db, () => ({
                  memories: memories?.list() ?? [],
                }))
              } catch (error) {
                log("stale_routine_answers_kept", {
                  reason:
                    error instanceof Error ? error.message : "unknown error",
                })
              }
            if (!hasPreparations) return
            try {
              await dropStalePreparations(db, {
                memories: memories?.list() ?? [],
              })
            } catch (error) {
              // The next run drops them before it writes any.
              log("stale_preparations_kept", {
                reason:
                  error instanceof Error ? error.message : "unknown error",
              })
            }
            replyPreparer?.schedule()
          },
        })
  const replyPreparer =
    config.api.modelBaseUrl === undefined || !hasPreparations
      ? undefined
      : createReplyPreparer(async () => {
          const [queue, modelId, owner, timezone] = await Promise.all([
            model.getMainQueue(),
            model.getModelId(),
            profile.getProfile(),
            ownersTimezone(profile),
          ])
          return {
            db,
            queue,
            modelId,
            contextTokens: model.getContextTokens(),
            ownerName: owner?.displayName ?? "",
            ...(memories === undefined
              ? {}
              : { memories: () => ({ memories: memories.list() }) }),
            ownerSignature: owner?.signature ?? "",
            timezone,
            excludeSenders: mailOwner().excludeSenders,
          }
        }, log)
  // What a reader outside the Mac may be given of an item is judged and summed up by the main model
  // (ADR 0023).
  const accessModel = async (): Promise<AccessModel> => {
    const [queue, modelId] = await Promise.all([
      model.getMainQueue(),
      model.getModelId(),
    ])
    return { queue, modelId, contextTokens: model.getContextTokens() }
  }
  let unaskedMail: UnaskedMail | undefined
  let writtenTexts: WrittenTexts = []
  const messagesChoice = createMessagesChoice(() => messagesTimer?.runNow())
  const accessItems = createUnitReader(
    db,
    () => ownerAddresses(db, ownAccounts()),
    () => unaskedMail,
    () => writtenTexts
  )
  const { onDeviceSocket } = config
  const outside =
    config.api.modelBaseUrl === undefined
      ? undefined
      : createAskOutside({
          db,
          reader: accessItems,
          textsOf: messagesChoice.isOf,
          gate: {
            ...inferenceClient,
            rules: async () => {
              const access = await inferenceClient.rules()
              unaskedMail = access.unasked
              messagesChoice.heard(access.messages)
              return access
            },
          },
          model: accessModel,
          ...(onDeviceSocket === undefined
            ? {}
            : {
                apple: createAppleOnDeviceClient({
                  socketPath: onDeviceSocket,
                  onFallback: (reason) =>
                    log("inference.apple_failed", { reason }),
                }),
              }),
          log,
        })
  /** The owner's own patterns, which the gate hides by; undefined when it cannot be asked. */
  const ownPatterns = async (): Promise<readonly string[] | undefined> => {
    try {
      return (await inferenceClient.rules()).patterns ?? []
    } catch (error) {
      log("access.patterns_unreadable", {
        reason: error instanceof Error ? error.name : "unknown",
      })
      return undefined
    }
  }
  const ahead = createAhead({
    db,
    reader: accessItems,
    ...(config.api.modelBaseUrl === undefined ? {} : { model: accessModel }),
    log,
  })
  const factsDeps: FactsDeps = {
    db,
    reader: accessItems,
    model: accessModel,
    opensArea: ahead.opensArea,
    textsCurrent: messagesChoice.current,
    words: ahead.words,
    wanted: ahead.want,
  }
  const facts = createFacts(factsDeps)
  const look = createLook({ ...factsDeps, listed: ahead.listed }, facts)
  // Every source core is set up to read, and how often it does.
  const readEvery = new Map<string, number>()
  /**
   * Names a sync that core has started, to whoever asks what changed and to the doctor, which
   * allows it `longestMs` between two reads.
   */
  const reads = (name: string, everyMs: number, longestMs = everyMs): void => {
    readEvery.set(name, everyMs)
    syncStatus.started(name, longestMs)
  }
  const changes = createChanges({
    ...factsDeps,
    facts,
    sources: () => readEvery,
  })
  // The replies to an email the owner approved together with hearing them (ADR 0026).
  const replies = createReplies({
    db,
    reader: accessItems,
    model: accessModel,
    words: ahead.words,
    listed: ahead.listed,
    own: () => ownerAddresses(db, ownAccounts()),
    checkedAt: syncStatus.syncedAt,
    log,
  })
  const passwordAbort = new AbortController()
  let passwordScan = Promise.resolve()
  const lookForPasswords = (): void => {
    passwordScan = passwordScan.then(async () => {
      try {
        const found = await findPasswords(db, passwordAbort.signal)
        if (found > 0) log("passwords_noticed", { items: String(found) })
      } catch (error) {
        log("password_scan_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      }
    })
  }
  const accessTimer = setInterval(ahead.schedule, AHEAD_TICK_INTERVAL_MS)
  accessTimer.unref()
  const onBatchCommitted = (): void => {
    scheduleReplies()
    scheduleTriage()
    lookForPasswords()
    ahead.schedule()
  }
  // The extractions table exists once the ledger is applied (not while `ledger_pending`).
  const hasExtractions =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'extractions'"
      )
      .get() !== undefined
  const extractionAbort = new AbortController()
  let extractionScheduling = Promise.resolve()
  const buildExtractor = async (): Promise<Extractor> => {
    const [queue, modelId, profileRow] = await Promise.all([
      model.getQueue(),
      model.getModelId(),
      profile.getProfile(),
    ])
    return createExtractor({
      db,
      model: queuedModelClient(queue),
      config: { model: modelId },
      gate,
      triage: triageConfigFrom(
        config.api.triage ?? {},
        profileRow?.timezone ?? "Etc/UTC"
      ),
      isOutgoing: (docId) => isOutgoingMail(db, docId, ownAccounts()),
      eventCalendar,
      log: (event) => log(event.event, { docId: event.docId }),
    })
  }
  const logExtractionResult = (docId: string, result: ExtractionResult): void =>
    log("document_extracted", {
      docId,
      status: result.status,
      obligations: String(result.obligationIds.length),
      confirmations: String(result.confirmations.length),
    })
  // One document at a time, every model call on the queue's background lane behind any Ask.
  const scheduleExtraction = (documents: readonly IndexedDocument[]): void => {
    if (!hasExtractions || extractionAbort.signal.aborted) return
    extractionScheduling = extractionScheduling.then(async () => {
      try {
        await extractIngested(await buildExtractor(), documents, {
          signal: extractionAbort.signal,
          onResult: logExtractionResult,
          onError: (docId, error) =>
            log("extraction_failed", {
              docId,
              reason: error instanceof Error ? error.message : "unknown error",
            }),
        })
      } catch (error) {
        if (extractionAbort.signal.aborted) return
        log("extraction_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      }
    })
  }
  // The backfill extracts recent documents whose extraction failed or was cut off by a restart,
  // and older ones when the owner opts in. A tick joins the same serial chain as ingest-time
  // extraction, one is queued at a time, and its model calls take the background lane like theirs.
  const backfill =
    hasExtractions && config.api.modelBaseUrl !== undefined
      ? createExtractionBackfill(db, config.api.extractionBackfill, {
          onResult: logExtractionResult,
          onFailure: (docId, reason, failures) =>
            log("extraction_backfill_failed", {
              docId,
              reason,
              failures: String(failures),
            }),
        })
      : undefined
  let backfillQueued = false
  const backfillTick = (): Promise<void> => {
    if (
      backfill === undefined ||
      backfillQueued ||
      extractionAbort.signal.aborted
    )
      return Promise.resolve()
    backfillQueued = true
    extractionScheduling = extractionScheduling.then(async () => {
      try {
        const tick = await backfill.tick(buildExtractor, extractionAbort.signal)
        if (tick.attempted > 0)
          log("extraction_backfill_ticked", {
            attempted: String(tick.attempted),
            extracted: String(tick.extracted),
            failed: String(tick.failed),
          })
      } catch (error) {
        if (extractionAbort.signal.aborted) return
        log("extraction_backfill_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      } finally {
        backfillQueued = false
      }
    })
    return extractionScheduling
  }
  const backfillTimer =
    backfill === undefined
      ? undefined
      : startSyncTimer(backfillTick, BACKFILL_TICK_INTERVAL_MS)
  const onIngested = (documents: readonly IndexedDocument[]): void => {
    scheduleExtraction(documents)
    lookForPasswords()
    ahead.schedule()
    digestScheduling = digestScheduling.then(async () => {
      try {
        scheduleIngestedDigests(
          db,
          await getDigestService(),
          documents,
          (sha256) => isOutgoingMail(db, sha256, ownAccounts())
        )
      } catch (error) {
        log("digest_schedule_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      }
    })
  }
  // Before the first syncs, which store nothing without an entity: the profile store runs calls in
  // order. The audit row needs the gate, so a gate that is not up yet means another try.
  const firstEntityTimer = startSyncTimer(async () => {
    try {
      if ((await profile.ensureFirstEntity()) !== null)
        log("first_entity_created")
      firstEntityTimer.stop()
    } catch (error) {
      log("first_entity_failed", {
        reason: error instanceof Error ? error.message : "unknown error",
      })
    }
  }, FIRST_ENTITY_RETRY_INTERVAL_MS)
  let gmailTimer: ReturnType<typeof startSyncTimer> | undefined
  const gmailClient =
    config.api.gmailProxyUrl === undefined
      ? undefined
      : createGmailClient(
          createGmailEgressTransport({ proxyUrl: config.api.gmailProxyUrl })
        )
  if (gmailClient !== undefined) {
    const sync = createGmailSyncRuntime({
      db,
      gate: syncGate,
      profile,
      client: gmailClient,
      parser,
      onIngested,
      onBatchCommitted,
      syncStatus: syncStatus.recorder,
      onAccount: (accountRef) =>
        addAccount({
          connector: GMAIL_CONNECTOR,
          healthName: GMAIL_CONNECTOR,
          accountRef,
          label: "Gmail",
        }),
      log,
    })
    reads(GMAIL_CONNECTOR, GMAIL_SYNC_INTERVAL_MS)
    gmailTimer = startSyncTimer(sync, GMAIL_SYNC_INTERVAL_MS, () =>
      macRetryAt(syncGate, GMAIL_CONNECTOR)
    )
  }
  let protonTimer: ReturnType<typeof startSyncTimer> | undefined
  const protonSource = createProtonMailClient({ socketPath: config.gateSocket })
  if (config.api.protonUsername !== undefined) {
    addAccount({
      connector: PROTON_CONNECTOR,
      healthName: PROTON_HEALTH_NAME,
      accountRef: config.api.protonUsername,
      label: "Proton Mail",
    })
    const sync = createProtonSyncRuntime({
      db,
      gate: syncGate,
      profile,
      source: protonSource,
      username: config.api.protonUsername,
      parser,
      onIngested,
      onBatchCommitted,
      syncStatus: syncStatus.recorder,
      log,
    })
    reads(PROTON_HEALTH_NAME, PROTON_SYNC_INTERVAL_MS)
    protonTimer = startSyncTimer(sync, PROTON_SYNC_INTERVAL_MS, () =>
      macRetryAt(syncGate, PROTON_HEALTH_NAME)
    )
  }
  /** The mail accounts whose inbox can be read. Gmail's address is known after its first sync. */
  const catchUpAccounts = (): CatchUpAccount[] => [
    ...(config.api.protonUsername === undefined
      ? []
      : [protonCatchUpAccount(protonSource, config.api.protonUsername)]),
    ...(gmailClient === undefined
      ? []
      : accounts
          .list()
          .filter(({ connector }) => connector === GMAIL_CONNECTOR)
          .map(({ accountRef }) =>
            gmailCatchUpAccount(
              db,
              gmailClient,
              { accountRef, entities: profile },
              { onIndexed: onBatchCommitted }
            )
          )),
  ]
  const catchUp = !hasEvents
    ? undefined
    : createEmailCatchUp({
        db,
        owner: mailOwner,
        accounts: catchUpAccounts,
        gate,
        lists: createMailSortClient({ socketPath: config.gateSocket }),
        health: syncGate,
        ...(config.api.modelBaseUrl === undefined
          ? {}
          : {
              // Senders and subjects stay on this Mac whatever the rules open.
              model: async () => {
                const [queue, modelId] = await Promise.all([
                  model.getMainQueue(),
                  model.getModelId(),
                ])
                return { queue, modelId }
              },
            }),
        log,
      })
  const catchUpTimer =
    catchUp === undefined
      ? undefined
      : startSyncTimer(catchUp.tick, CATCH_UP_TICK_INTERVAL_MS)
  let appleCalendarTimer: ReturnType<typeof startSyncTimer> | undefined
  let apple: DataPlane["apple"]
  if (config.appleCalendars !== undefined) {
    const appleClient = createAppleClient({ socketPath: config.gateSocket })
    apple = { client: appleClient, selection: config.appleCalendars }
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate: syncGate,
      client: appleClient,
      entities: profile,
      selection: config.appleCalendars,
      onCalendar: ({ id, title }) => {
        if (id.length > 320) return
        addAccount({
          connector: APPLE_CALENDAR_CONNECTOR,
          healthName: APPLE_CALENDAR_CONNECTOR,
          accountRef: id,
          label: appleCalendarLabel(title),
        })
      },
      onBatchCommitted,
      syncStatus: syncStatus.recorder,
      log,
    })
    reads(APPLE_CALENDAR_CONNECTOR, APPLE_CALENDAR_SYNC_INTERVAL_MS)
    appleCalendarTimer = startSyncTimer(sync, APPLE_CALENDAR_SYNC_INTERVAL_MS)
  }
  let drive: DriveSyncRuntime | undefined
  let driveTimer: ReturnType<typeof startSyncTimer> | undefined
  if (config.drive !== undefined) {
    addAccount({
      connector: DRIVE_CONNECTOR,
      healthName: DRIVE_CONNECTOR,
      accountRef: DRIVE_ACCOUNT_REF,
      label: "Google Drive",
    })
    drive = createDriveSyncRuntime({
      db,
      gate: syncGate,
      client: createDriveClient(
        createDriveTransport({ proxyUrl: config.drive.proxyUrl })
      ),
      entities: profile,
      checkEveryMs: config.drive.checkEveryMs,
      onIngested,
      syncStatus: syncStatus.recorder,
      log,
    })
    reads(DRIVE_CONNECTOR, config.drive.checkEveryMs)
    driveTimer = startSyncTimer(drive.tick, DRIVE_TICK_INTERVAL_MS)
  }
  const thingsClient = createThingsClient({ socketPath: config.gateSocket })
  const things = createThingsSyncRuntime({
    db,
    gate: syncGate,
    client: thingsClient,
    entities: profile,
    readEveryMs: config.thingsSyncMs,
    onBatchCommitted,
    syncStatus: syncStatus.recorder,
    log,
  })
  reads(THINGS_CONNECTOR, config.thingsSyncMs)
  const thingsTimer = startSyncTimer(things.tick, THINGS_TICK_INTERVAL_MS)
  if (process.platform === "darwin")
    reads(MESSAGES_CONNECTOR, MESSAGES_SYNC_INTERVAL_MS)
  const messagesTimer =
    process.platform === "darwin"
      ? startSyncTimer(
          createMessagesSyncRuntime({
            db,
            gate: syncGate,
            client: createMessagesClient({ socketPath: config.gateSocket }),
            entities: profile,
            onBatchCommitted: () => {
              conversation?.refreshIndex()
              onBatchCommitted()
            },
            onChoice: messagesChoice.synced,
            syncStatus: syncStatus.recorder,
            log,
          }),
          MESSAGES_SYNC_INTERVAL_MS
        )
      : undefined
  const simplefin =
    config.simplefin === undefined
      ? undefined
      : createSimpleFinRuntime({
          db,
          gate: syncGate,
          client: createSimpleFinClient({
            proxyUrl: config.simplefin.proxyUrl,
          }),
          config: config.simplefin.config,
          ...(config.simplefin.syncTime === undefined
            ? {}
            : { syncTime: config.simplefin.syncTime }),
          syncStatus: syncStatus.recorder,
          log,
        })
  // Once a day at a set time, or else every few hours.
  if (config.simplefin !== undefined)
    reads(
      SIMPLEFIN_CONNECTOR,
      config.simplefin.syncTime === undefined
        ? SIMPLEFIN_SYNC_INTERVAL_MS
        : DAY_MS,
      SIMPLEFIN_LONGEST_WAIT_MS
    )
  const simplefinTimer =
    simplefin === undefined
      ? undefined
      : startSyncTimer(simplefin.sync, SIMPLEFIN_TICK_INTERVAL_MS, () =>
          macRetryAt(syncGate, SIMPLEFIN_CONNECTOR)
        )
  if (config.filesSync) reads(FILES_CONNECTOR, FILES_SYNC_EVERY_MS)
  const fileTimer = config.filesSync
    ? startSyncTimer(
        createScheduledFiles({
          db,
          files,
          onIngested,
          syncStatus: syncStatus.recorder,
          log,
        }),
        FILES_TICK_INTERVAL_MS
      )
    : undefined
  // Asks the gate for the signed folders each time; with none signed it does nothing more.
  const protonDrive = createProtonDriveSync({
    db,
    drive: createProtonDriveClient({ socketPath: config.gateSocket }),
    parser,
    entityId: async () => (await profile.getDefaultEntityId()) ?? undefined,
    onIngested,
    syncStatus: syncStatus.recorder,
    log,
  })
  reads(PROTON_DRIVE, PROTON_DRIVE_LIST_EVERY_MS)
  const protonDriveTimer = startSyncTimer(
    protonDrive.tick,
    PROTON_DRIVE_TICK_INTERVAL_MS
  )
  const healthTimer = startSyncTimer(
    createHealthReporter({
      client: createHealthClient({ socketPath: config.gateSocket }),
      facts: createCoreHealth({
        db,
        syncs: syncStatus.records,
        indexFailing: syncStatus.indexFailing,
        waitingFiles: () => (drive === undefined ? 0 : waitingFiles(db)),
        model: model.health,
        defaultEntity: () => profile.getDefaultEntityId(),
        ownerName: async () => (await profile.getProfile())?.displayName ?? "",
        reads: {
          calendars: config.appleCalendars !== undefined,
          folders: config.filesSync === true,
        },
        pickedFolders: async () => (await files.roots()).roots.length,
        connections: gate.getConnectorHealth,
        ...(catchUp === undefined ? {} : { inbox: catchUp.health }),
        ...(simplefin === undefined ? {} : { accounts: simplefin.accounts }),
      }),
      log,
    }),
    HEALTH_TICK_MS
  )
  const stopGmailSync = (): void => gmailTimer?.stop()
  const stopProtonSync = (): void => protonTimer?.stop()
  const confirmCard = createConfirmCardResolver({
    db,
    gate,
    config: async () =>
      triageConfigFrom(config.api.triage ?? {}, await ownersTimezone(profile)),
  })
  scheduleReplies()
  scheduleTriage()
  lookForPasswords()
  // Replies run first on every tick so an `afterDays` threshold is crossed without a new sync.
  const triageTimer = setInterval(onBatchCommitted, TRIAGE_TICK_INTERVAL_MS)
  triageTimer.unref()
  const connectorHealth =
    simplefin === undefined
      ? gate.getConnectorHealth
      : withSimpleFinStatus(gate.getConnectorHealth, simplefin)
  // The one clock of everything that eido does by itself at a time, the morning brief included.
  const routines = !hasRoutines
    ? undefined
    : createRoutines(db, {
        gate:
          config.routineGate ??
          createRoutineClient({ socketPath: config.gateSocket }),
        timezone: () => ownersTimezone(profile),
        ownerName: async () => (await profile.getProfile())?.displayName ?? "",
        own: () => ownerAddresses(db, ownAccounts()),
        ...(memories === undefined
          ? {}
          : { memories: () => ({ memories: memories.list() }) }),
        // The queue runs on the Mac's models alone, and a step is given no way to an AI outside
        // eido: what a routine reads never leaves the Mac.
        ...(config.api.modelBaseUrl === undefined
          ? {}
          : {
              model: async () => {
                const queue = await model.getQueue()
                return {
                  queue,
                  budgetTokens: askBudget(model.getContextTokens()),
                }
              },
            }),
        targets: {
          emailConnectors: async () =>
            emailConnectorChoices(accounts.list(), await connectorHealth()),
          things: thingsClient,
          ...(apple === undefined ? {} : { apple }),
        },
        passwordsOf: (sha256) =>
          accessItems.passwordsOf({
            ref: { kind: "document", sha256 },
            sources: [sha256],
          }),
        beforeReading: () => things.freshen(THINGS_ROUTINE_WAIT_MS),
        // Calendar events are not in a brief, so their sync is not waited for.
        inputsReady: briefInputsReady({
          connectors: [
            ...(gmailTimer === undefined ? [] : [GMAIL_CONNECTOR]),
            ...(protonTimer === undefined ? [] : [PROTON_HEALTH_NAME]),
            THINGS_CONNECTOR,
          ],
          gate: syncGate,
          syncStatus: syncStatus.list,
          work: () => [extractionScheduling, replyScheduling, triageScheduling],
        }),
        onError: (error) =>
          log("routine_failed", { reason: errorLabel(error) }),
      })
  // The remote assistant's jobs (#1337): core polls the gate and answers from its own index.
  const assistantWork = startAssistantWork({
    client: createAssistantWorkClient({
      socketPath: config.gateSocket,
      onAccess: (access) => {
        unaskedMail = access.unasked
        writtenTexts = access.written ?? []
        messagesChoice.heard(access.messages)
        ahead.learn(access)
      },
    }),
    handle: async (job, signal) => {
      switch (job.kind) {
        case "reply_tracking":
          return replyTracking(
            db,
            new Date(),
            { party: job.party, layers: job.layers, ...ahead.words() },
            {
              threadOf: await look.thread(
                topicsIn(job.layers, "email"),
                job.apart,
                signal
              ),
              read: accessItems.ofDocument,
            }
          )
        case "look":
          ahead.learn({ layers: job.layers })
          return look.look(job, signal)
        case "look_replies":
          ahead.learn({ layers: job.layers })
          return replies.look(job, signal)
        case "look_texts":
          return replies.mine(job)
            ? replies.texts(job, signal)
            : look.texts(job, signal)
        case "text_target":
          return look.target(job, signal)
        case "changes":
          return changes.changes(job, signal)
        case "sources":
          return changes.sources()
        case "ask": {
          // The main local model only (#1338): the question came from outside, and the answer
          // leaves. It stops at the gate's deadline, or when core stops.
          ahead.learn({ layers: job.layers })
          const local = await accessModel()
          return assistantAsk(
            {
              question: job.question,
              party: job.party,
              apart: job.apart,
              mail: job.mail,
              rules: { layers: job.layers, ...ahead.words() },
            },
            {
              db,
              reader: accessItems,
              textsCurrent: messagesChoice.current,
              model: local,
              wanted: ahead.want,
              queue: local.queue,
              budgetTokens: askBudget(model.getContextTokens()),
              timezone: await ownersTimezone(profile),
            },
            { signal }
          )
        }
      }
    },
    log,
  })
  log("started", {
    dataDir: config.dataDir,
    db: config.dbPath,
    gateSocket: config.gateSocket,
    env: Object.keys(env).sort().join(","),
  })
  return {
    db,
    ...(conversation === undefined ? {} : { conversation }),
    ...(memories === undefined ? {} : { memories }),
    conversationIndex,
    gate,
    settings: createSettingsClient({ socketPath: config.gateSocket }),
    fileRoots: fileClient,
    ...(outside === undefined ? {} : { outside }),
    askReaders: { apple: onDeviceSocket !== undefined },
    profile,
    files,
    obligations,
    accessAudit,
    confirmCard,
    ...(apple === undefined ? {} : { apple }),
    things: thingsClient,
    log,
    stopGmailSync,
    stopProtonSync,
    freshen: async () => {
      await Promise.all([
        drive?.freshen(DRIVE_ASK_WAIT_MS),
        things.freshen(THINGS_ASK_WAIT_MS),
      ])
    },
    connectorHealth,
    ...(routines === undefined ? {} : { routines }),
    ...(simplefin === undefined
      ? {}
      : {
          syncSimpleFin: simplefin.syncNow,
          simplefinAccounts: { db, backfill: simplefin.backfill },
        }),
    connectorAccounts: accounts.list,
    mailOwner,
    ...(catchUp === undefined ? {} : { catchUp }),
    connectorSyncStatus: syncStatus.list,
    getInferenceQueue: model.getQueue,
    ...(config.api.modelBaseUrl === undefined
      ? {}
      : {
          tryAccess: async (request, signal) => {
            const own = await ownPatterns()
            const words = ahead.words()
            return tryAccess(
              request,
              await accessModel(),
              {
                ...words,
                flags: own ?? words.flags,
                current: own !== undefined,
              },
              accessItems.senders,
              signal
            )
          },
        }),
    getDigestService,
    getModelContextTokens: model.getContextTokens,
    scheduleIngestedDocuments: onIngested,
    scheduleReplyObligations: onBatchCommitted,
    ...(parser === undefined
      ? {}
      : { uploads: { db, parser, entities: profile, onIngested } }),
    close: async () => {
      fileTimer?.stop()
      // Not waited for: a folder's first listing can take minutes.
      protonDriveTimer.stop()
      healthTimer.stop()
      protonDrive.stop()
      await fileTimer?.inFlight()
      firstEntityTimer.stop()
      stopGmailSync()
      stopProtonSync()
      appleCalendarTimer?.stop()
      thingsTimer.stop()
      messagesTimer?.stop()
      driveTimer?.stop()
      simplefinTimer?.stop()
      backfillTimer?.stop()
      clearInterval(triageTimer)
      clearInterval(accessTimer)
      passwordAbort.abort()
      extractionAbort.abort()
      catchUpTimer?.stop()
      await catchUp?.stop()
      await replyPreparer?.stop()
      routines?.stop()
      await assistantWork.stop()
      await replies.stop()
      await ahead.stop()
      await passwordScan
      await routines?.whenIdle()
      await firstEntityTimer.inFlight()
      await healthTimer.inFlight()
      await gmailTimer?.inFlight()
      await protonTimer?.inFlight()
      await appleCalendarTimer?.inFlight()
      await things.idle()
      await messagesTimer?.inFlight()
      await drive?.idle()
      await simplefinTimer?.inFlight()
      await backfillTimer?.inFlight()
      await simplefin?.idle()
      await digestScheduling
      await extractionScheduling
      await replyScheduling
      await triageScheduling
      await digestService?.whenIdle()
      await profile.drain()
      await obligations.drain()
      conversationIndex.close()
      db.close()
      log("stopped")
    },
  }
}

/**
 * Core's trial start (ADR 0029, `EIDO_TRIAL=1`): checks the settings, opens and migrates
 * eido-data.db, answers `GET /trial` on core's own port, and starts nothing else.
 */
export async function runTrial(
  env: Env
): Promise<{ port: number; close: () => Promise<void> }> {
  const address = {
    host: loopbackHost(env["EIDO_CORE_HOST"] || DEFAULT_CORE_HOST),
    port: portOf(env["EIDO_CORE_PORT"] || String(DEFAULT_CORE_PORT)),
  }
  // Core's own log is opened once the settings say where; until then the process's output is it.
  let log: Logger = (event, fields) => {
    process.stderr.write(`${event} ${JSON.stringify(fields ?? {})}\n`)
  }
  const outcome = tryDataPlane(
    () => {
      const config = dataPlaneConfig(env)
      secureDataDir(config.dataDir)
      secureDataFiles([config.dbPath, config.logPath])
      log = coreLog(config.logPath)
      dataPlaneParser(
        config.dataDir,
        config.api.gmailProxyUrl,
        process.platform,
        env["EIDO_PARSER_SOCKET"]
      )
      return () => openDataPlaneDb(config.dbPath, log)
    },
    (problem, error) => log("trial_failed", { problem, ...errorFields(error) })
  )
  log("trial", { ...outcome })
  return serveTrial({ ...outcome, ...trialCommit(env) }, address, log)
}
/** What one request of Ask may read, in estimated tokens: half of what the model holds at most. */
const askBudget = (contextTokens: number): number =>
  Math.max(
    1,
    Math.min(ASK_CONTEXT_BUDGET_TOKENS, Math.floor(contextTokens / 2))
  )

/** Starts core's API for `plane` and logs where it listens. */
export async function serveDataPlane(
  plane: DataPlane,
  config: CoreApiConfig
): Promise<CoreApi> {
  const modelBaseUrl = config.modelBaseUrl
  const { memories } = plane
  /** What a draft or a spoken answer is written with. Nothing here can save one. */
  const known: PromptMemories | undefined =
    memories === undefined
      ? undefined
      : { known: () => ({ memories: memories.list() }) }
  const getQueue = plane.getInferenceQueue
  const getDigestService = plane.getDigestService
  const inOrder = createConversationOrder()
  const early = createEarlyWork(async (signal) =>
    warmAsk(abortable(await getQueue(), signal))
  )
  const ask =
    modelBaseUrl === undefined
      ? undefined
      : async (
          question: string,
          caller: {
            role: AskRole
            onText?: (delta: string) => void
            onFound?: AskDeps["onFound"]
            signal: AbortSignal
            conversationId: string
            typed?: true
            spoken: boolean
            outside?: readonly string[]
            askId?: string
          }
        ) => {
          const { signal, onFound } = caller
          const onText =
            caller.onText === undefined ? {} : { onText: caller.onText }
          const turn = {
            signal,
            ...onText,
            // What was found and not cited is for the owner's eyes only, and so is asking an AI
            // outside eido: their rules opened it to answer them. A spoken answer has no place to
            // say who read what, so that one stays on the Mac.
            ...(onFound === undefined || caller.role !== "owner"
              ? {}
              : { onFound }),
            ...(plane.outside === undefined ||
            caller.role !== "owner" ||
            caller.spoken
              ? {}
              : { outside: onlyAgreed(plane.outside, caller.outside) }),
          }
          const settings: AskSettingsDeps = {
            role: caller.role,
            toolkit: (posture) =>
              createGateSettingsToolkit({
                docsRoot: DOCS_ROOT,
                gate: plane.settings,
                files: plane.fileRoots,
                posture,
              }),
          }
          const timezone = await ownersTimezone(plane.profile)
          const { conversationId, askId = randomUUID() } = caller
          const collectionId =
            plane.conversation?.getConversation(conversationId)?.collectionId ??
            null
          const inCollection = collectionId === null ? {} : { collectionId }
          // The first call connects the model, which then says how much it reads.
          const modelQueue = await getQueue()
          const askBudgetTokens = askBudget(plane.getModelContextTokens())
          // The threads are the owner's. Anyone else's question reads none of what was said there
          // and is not added to it, where a later prompt would take it for the owner's own words.
          const conversation =
            caller.role === "owner" ? plane.conversation : undefined
          if (conversation === undefined) {
            if (question.trim() === "/compact") {
              return compactAskResult("Nothing to compact yet")
            }
            const freshened = startFreshen(plane)
            return askPipeline(question, plane.db, modelQueue, {
              timezone,
              freshened,
              digest: await getDigestService(),
              budgetTokens: askBudgetTokens,
              settings,
              routing: askRouting(
                {
                  leanings: NO_LEANINGS,
                  timezone,
                  budgetTokens: askBudgetTokens,
                  ...onText,
                },
                proposer,
                plane.routines?.draft,
                caller.spoken
              ),
              ...inCollection,
              ...turn,
            })
          }
          const compactOptions = {
            thresholdTokens: Math.max(1, Math.floor(askBudgetTokens / 2)),
            keepRecentTokens: Math.max(1, Math.floor(askBudgetTokens / 4)),
          }
          // A question asked again after a failure is stored already, with no answer.
          const priorTurns = conversation
            .turnsForModel(conversationId)
            .filter((turn) => turn.id !== askId)
          // Together with the turns: a memory that goes while they are summed up is still known here.
          const remembering =
            memories === undefined
              ? undefined
              : turnMemories({
                  store: memories,
                  queue: modelQueue,
                  question: { id: askId, text: question },
                  earlier: priorTurns,
                  typed: caller.typed === true,
                  signal,
                })
          const queue = remembering?.queue ?? modelQueue
          const stoppable = abortable(queue, signal)
          const command = await dispatchCommand(question, conversationId, {
            store: conversation,
            queue: stoppable,
            timezone,
            options: compactOptions,
          })
          if (command.handled) {
            return compactAskResult(command.reply)
          }
          const freshened = startFreshen(plane)
          if (!conversation.hasTurn(askId))
            await conversation.appendTurn(conversationId, {
              id: askId,
              role: "user",
              text: question,
              at: new Date().toISOString(),
              sources: [],
            })
          const stored = storedSummary(
            conversation,
            conversationId,
            () => new Date()
          )
          const compacted = await compactConversation(
            priorTurns,
            compactOptions,
            { queue: stoppable, timezone, stored }
          )
          const summedUp = stored.inUse(priorTurns)
          /** For a prompt built now. A summary goes with any turn that was left out since. */
          const earlier = (): readonly Turn[] => {
            const left = stored.inUse(summedUp)
            return left.length === summedUp.length
              ? compacted.turns
              : compacted.turns.filter((each) => left.includes(each))
          }
          // From here a stopped turn rejects: its question is stored, and no answer is.
          signal.throwIfAborted()
          return inOrder(conversationId, signal, async () => {
            const result = await askPipeline(question, plane.db, queue, {
              ...(remembering === undefined
                ? {}
                : { memory: remembering.memory }),
              timezone,
              freshened,
              digest: await getDigestService(),
              budgetTokens: askBudgetTokens,
              conversation: earlier,
              allocateSourceTag: (sourceRef) =>
                conversation.allocateSourceTag(conversationId, sourceRef),
              settings,
              routing: askRouting(
                {
                  // The question was just stored, so the leanings count it.
                  leanings: computeLeanings(
                    conversation,
                    conversation.leaningsResetAt()
                  ),
                  conversation: earlier,
                  timezone,
                  budgetTokens: askBudgetTokens,
                  ...onText,
                },
                proposer,
                plane.routines?.draft,
                caller.spoken,
                () => {
                  const digest =
                    conversation.getConversationDigest(conversationId)
                  return {
                    turns: stored.inUse(priorTurns),
                    ...(digest === undefined ? {} : { digest: digest.text }),
                  }
                }
              ),
              ...inCollection,
              ...turn,
              // An AI outside eido is told the question word for word.
              ...(remembering?.saysMemory === true
                ? { outside: undefined }
                : {}),
            })
            const answerTurn = randomUUID()
            try {
              await remembering?.link(answerTurn, result)
              // Refused, as any answer whose source went meanwhile is, when a text it cites was removed.
              await conversation.appendTurn(
                conversationId,
                {
                  id: answerTurn,
                  role: "assistant",
                  text: result.answer,
                  at: new Date().toISOString(),
                  sources: result.citations.map((citation) => citation.tag),
                  ...(result.route === undefined
                    ? {}
                    : { route: result.route }),
                  ...(result.readBy === undefined
                    ? {}
                    : { readBy: result.readBy }),
                  ...(result.alsoAsked === undefined
                    ? {}
                    : { alsoAsked: result.alsoAsked }),
                },
                result.citations.map((citation) => citation.documentId)
              )
            } catch (error) {
              // A memory that was saved is there, so the owner has to hear of it.
              if (result.remembered === undefined)
                // A change was proposed all the same: only the answer that says so is lost.
                throw result.route === "propose"
                  ? new GateUnconfirmedError("the answer was not stored")
                  : error
              plane.log("ask_answer_not_stored")
              // Not of the rest, which may quote a text that is gone.
              if (result.citations.length > 0)
                return {
                  ...codeAnswer(
                    [
                      result.memoryNote,
                      "I couldn’t answer the rest. Please ask it again.",
                    ]
                      .filter(Boolean)
                      .join(" ")
                  ),
                  remembered: result.remembered,
                }
            }
            // What the next question would summarize before anything else, from the same turns and
            // options. Cut short, it stores nothing and that question does it itself.
            early.start((signal) => {
              const turns = conversation.turnsForModel(conversationId)
              return compactConversation(turns, compactOptions, {
                queue: abortable(
                  memories === undefined
                    ? modelQueue
                    : queueForTurns(modelQueue, memories, turns),
                  signal
                ),
                lane: "background",
                timezone,
                stored,
              })
            })
            return result
          })
        }
  // A voice turn keeps no conversation: each spoken question stands alone (ADR 0016).
  const voiceTurn =
    modelBaseUrl === undefined
      ? undefined
      : async (
          transcript: string,
          caller: VoiceTurnCaller,
          signal: AbortSignal
        ) => {
          const freshened = startFreshen(plane)
          return runVoiceTurn(transcript, caller, {
            signal,
            freshened,
            db: plane.db,
            queue: await getQueue(),
            budgetTokens: askBudget(plane.getModelContextTokens()),
            ...(known === undefined ? {} : { memory: known }),
            timezone: await ownersTimezone(plane.profile),
            digest: await getDigestService(),
            settings: {
              role: caller.role,
              toolkit: (posture) =>
                createGateSettingsToolkit({
                  docsRoot: DOCS_ROOT,
                  gate: plane.settings,
                  files: plane.fileRoots,
                  posture,
                }),
            },
          })
        }
  // The text stays on the Mac, whatever the owner's rules open: the queue holds only its models.
  const cleanNames = (text: string) =>
    findCleanNames(text, {
      db: plane.db,
      ...(modelBaseUrl === undefined ? {} : { queue: getQueue }),
    })
  const draftReply =
    modelBaseUrl === undefined
      ? undefined
      : createReplyDrafter({
          db: plane.db,
          gate: plane.gate,
          queue: getQueue,
          limiter: createProposalLimiter({
            maxProposalsPerHour: DRAFT_PROPOSALS_PER_HOUR,
          }),
          budgetTokens: () => askBudget(plane.getModelContextTokens()),
          charsPerToken: DEFAULT_CHARS_PER_TOKEN,
          ...(known === undefined ? {} : { memory: known }),
          timezone: () => ownersTimezone(plane.profile),
        })
  const proposer: ProposalRouteDeps | undefined =
    modelBaseUrl === undefined
      ? undefined
      : {
          db: plane.db,
          gate: plane.gate,
          queue: getQueue,
          limiter: createProposalLimiter({
            maxProposalsPerHour: PROPOSALS_PER_HOUR,
          }),
          budgetTokens: () => askBudget(plane.getModelContextTokens()),
          charsPerToken: DEFAULT_CHARS_PER_TOKEN,
          timezone: () => ownersTimezone(plane.profile),
          maxIntentsPerRequest: PROPOSAL_INTENTS_PER_REQUEST,
          emailConnectors: async () =>
            emailConnectorChoices(
              plane.connectorAccounts(),
              await plane.connectorHealth()
            ),
          ...(plane.apple === undefined ? {} : { apple: plane.apple }),
          things: plane.things,
        }
  const proposeFromText =
    proposer === undefined ? undefined : createProposer(proposer)
  let sweeping = false
  const digestFailures: DigestFailures = new Map()
  const sweep = async (): Promise<void> => {
    if (
      sweeping ||
      modelBaseUrl === undefined ||
      plane.conversation === undefined
    )
      return
    sweeping = true
    try {
      const queue = await getQueue()
      const result = await runDigestSweep(plane.conversation, {
        queue,
        ...(memories === undefined
          ? {}
          : { queueFor: (turns) => queueForTurns(queue, memories, turns) }),
        timezone: await ownersTimezone(plane.profile),
        now: () => new Date(),
        failures: digestFailures,
        config: {
          digestIdleTtlMinutes: config.conversationDigestIdleTtlMinutes,
        },
      })
      if (result.failed.length > 0) {
        plane.log("conversation_digest_sweep_failed", {
          count: String(result.failed.length),
        })
      }
    } catch {
      plane.log("conversation_digest_sweep_failed", { count: "unknown" })
    } finally {
      sweeping = false
    }
  }
  const stopDigestTimer = startConversationDigestTimer(sweep)
  const api = await listenCoreApi({
    log: plane.log,
    profile: plane.profile,
    obligations: plane.obligations,
    connectorHealth: plane.connectorHealth,
    ...(plane.syncSimpleFin === undefined
      ? {}
      : { syncSimpleFin: plane.syncSimpleFin }),
    ...(plane.simplefinAccounts === undefined
      ? {}
      : { simplefinAccounts: plane.simplefinAccounts }),
    ...(plane.apple === undefined
      ? {}
      : {
          appleTargets: {
            client: plane.apple.client,
            selection: plane.apple.selection,
          },
        }),
    fileFolders: plane.files,
    connectorAccounts: plane.connectorAccounts,
    connectorSyncStatus: plane.connectorSyncStatus,
    ...(ask === undefined
      ? {}
      : { ask: early.first(ask), onOpened: early.opened }),
    askReaders: plane.askReaders,
    ...(voiceTurn === undefined ? {} : { voiceTurn: early.first(voiceTurn) }),
    cleanNames: early.first(cleanNames),
    ...(draftReply === undefined
      ? {}
      : { draftReply: early.first(draftReply) }),
    mail: { db: plane.db, gate: plane.gate, owner: plane.mailOwner },
    texts: {
      db: plane.db,
      rules: async () => ({
        ownerName: (await plane.profile.getProfile())?.displayName ?? "",
        excludeSenders: plane.mailOwner().excludeSenders,
        timezone: await ownersTimezone(plane.profile),
      }),
      prepares: config.modelBaseUrl !== undefined,
      gate: plane.gate,
      changed: plane.scheduleReplyObligations,
    },
    ...(plane.catchUp === undefined
      ? {}
      : { catchUp: { db: plane.db, area: plane.catchUp } }),
    ...(plane.tryAccess === undefined ? {} : { tryAccess: plane.tryAccess }),
    ...(plane.routines === undefined
      ? {}
      : { routines: plane.routines.routes }),
    ...(proposeFromText === undefined
      ? {}
      : {
          // The request box; Ask's own propose route waits for its turn's freshening.
          proposeFromText: early.first(async (text, picks, caller) => {
            await plane.freshen()
            return proposeFromText(text, picks, {
              spoken: caller.spoken,
              ...(caller.role !== "owner" || known === undefined
                ? {}
                : { memory: known }),
            })
          }),
        }),
    confirmCard: plane.confirmCard,
    propose: plane.gate.propose,
    intentStatus: plane.gate.status,
    pendingApprovals: async () => (await plane.gate.listPending()).length,
    documents: { db: plane.db, accessAudit: plane.accessAudit },
    collections: { db: plane.db },
    ...(plane.uploads === undefined ? {} : { uploads: plane.uploads }),
    ...(plane.conversation === undefined
      ? {}
      : { conversations: plane.conversation }),
    ...(memories === undefined ? {} : { memories }),
    // Whoever signed in to the gate with a passkey is the owner, for as long as the gate says that
    // the session runs (#1330).
    sessions: {
      key: createWebSessionKey(
        async () => (await plane.settings.webSessionKey()).publicKey
      ),
      check: createSessionCheck(
        async (token) => (await plane.settings.webSessionLive(token)).live,
        undefined,
        () => plane.log("gate_outdated", { fix: "pnpm stack:update" }, "error")
      ),
    },
    ...config,
  })
  const closeApi = api.close.bind(api)
  api.close = async () => {
    stopDigestTimer()
    early.stop()
    await closeApi()
  }
  plane.log("listening", {
    host: api.host,
    port: String(api.port),
    basePath: config.basePath,
    allowedHosts: api.allowedHosts.join(","),
  })
  return api
}

/** The checkout's `docs/` directory, which the settings toolkit's `docs` tool reads (ADR 0015). */
const DOCS_ROOT = fileURLToPath(new URL("../../../docs/", import.meta.url))

/**
 * Starts reading what changed in Things and Drive, and returns the wait for it (capped by
 * `plane.freshen`), so a question's other steps run meanwhile and a turn that reads neither
 * never waits.
 */
function startFreshen(plane: Pick<DataPlane, "freshen">): () => Promise<void> {
  const reading = plane.freshen()
  // A turn that does not wait leaves a failure unheard.
  reading.catch(() => undefined)
  return () => reading
}

function askPipeline(
  question: string,
  db: DatabaseSync,
  queue: ReturnType<typeof createInferenceQueue>,
  turn: Pick<AskDeps, "timezone"> &
    Partial<
      Pick<
        AskDeps,
        | "budgetTokens"
        | "conversation"
        | "allocateSourceTag"
        | "digest"
        | "settings"
        | "onText"
        | "onFound"
        | "signal"
        | "freshened"
        | "routing"
        | "collectionId"
        | "memory"
      >
    >
) {
  return ask(question, {
    db,
    queue,
    budgetTokens: turn.budgetTokens ?? ASK_CONTEXT_BUDGET_TOKENS,
    ...turn,
  })
}

const NO_LEANINGS: Leanings = { email: 0, calendar: 0, files: 0, things: 0 }

/**
 * Turn routing for an Ask (#1286): a chat route is answered by one local `ask.chat` call. An
 * owner's propose route goes to the proposer behind POST /proposals (#1295), which only queues
 * intents for approval. `history` (recent raw turns and the stored digest) goes to the router only
 * (#1293); the plan step never receives a prior turn. It and the chat's turns are read as each
 * prompt is built.
 */
function askRouting(
  chat: {
    leanings: Leanings
    conversation?: () => readonly Turn[]
    timezone: string
    budgetTokens: number
    onText?: (delta: string) => void
  },
  proposer: ProposalRouteDeps | undefined,
  routine: AskRoutingDeps["routine"],
  /** The question was said aloud, so what it proposes waits for the owner. */
  spoken: boolean,
  history?: () => RouteHistory
): AskRoutingDeps {
  return {
    ...(history === undefined ? {} : { history }),
    chat: (question, _topic, client, memory) =>
      runChat(
        question,
        {
          ...chat,
          conversation: chat.conversation?.(),
          ...(memory === undefined ? {} : { memory }),
        },
        client
      ),
    ...(proposer === undefined
      ? {}
      : {
          propose: (text, signal, memory, queue) =>
            createProposer({
              ...proposer,
              queue: () => Promise.resolve(queue),
            })(text, undefined, {
              spoken,
              ...(signal === undefined ? {} : { signal }),
              ...(memory === undefined ? {} : { memory }),
            }),
        }),
    ...(routine === undefined ? {} : { routine }),
  }
}

function compactAskResult(answer: string) {
  return {
    status: "answered" as const,
    answer,
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      label: coverageLabel(0, 0),
    },
    facts: { matchCount: 0 },
    figures: [
      { key: "matched", value: 0, location: "/coverage/matched" },
      { key: "searched", value: 0, location: "/coverage/searched" },
      { key: "readInFull", value: 0, location: "/coverage/readInFull" },
    ] satisfies AskFigure[],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
  }
}

const SIGNALS = ["SIGTERM", "SIGINT"] as const
type Signal = (typeof SIGNALS)[number]

export type Launch =
  | { kind: "reexec"; args: string[]; env: Record<string, string> }
  | { kind: "run" }

/**
 * Re-run with only the allowlisted variables when the environment holds anything else, once:
 * the re-run process carries SCRUBBED_FLAG and never re-runs again.
 */
export function launchPlan(
  argv: readonly string[],
  execArgv: readonly string[],
  env: Env
): Launch {
  if (argv.includes(SCRUBBED_FLAG) || outsideAllowlist(env).length === 0) {
    return { kind: "run" }
  }
  return {
    kind: "reexec",
    args: [...execArgv, ...argv.slice(1), SCRUBBED_FLAG],
    env: dataPlaneEnv(env),
  }
}

type SignalSource = { once: (signal: Signal, listener: () => void) => unknown }

/**
 * The listening API keeps the process up. On the first stop signal it stops taking requests,
 * then closes the data plane once its queued store calls settle, even when closing the API fails;
 * resolves once both are closed.
 */
export function holdUntilStopped(
  plane: DataPlane,
  api: CoreApi,
  signals: SignalSource
): Promise<void> {
  return new Promise((resolve, reject) => {
    let stopped = false
    for (const signal of SIGNALS) {
      signals.once(signal, () => {
        if (stopped) return
        stopped = true
        const stop = async (): Promise<void> => {
          try {
            await api.close()
          } finally {
            await plane.close()
          }
        }
        stop().then(resolve, reject)
      })
    }
  })
}

type Child = {
  kill: (signal: Signal) => unknown
  once: (event: "exit", listener: (code: number | null) => void) => unknown
}
type Parent = {
  on: (signal: Signal, listener: () => void) => unknown
  exit: (code: number) => void
}

/** Passes stop signals on to the re-run process and exits with its exit code. */
export function forwardTo(child: Child, parent: Parent): void {
  for (const signal of SIGNALS) parent.on(signal, () => child.kill(signal))
  child.once("exit", (code) => parent.exit(code ?? 1))
}

if (import.meta.main) {
  const plan = launchPlan(process.argv, process.execArgv, process.env)
  if (plan.kind === "reexec") {
    const child = spawn(process.execPath, plan.args, {
      env: plan.env,
      stdio: "inherit",
    })
    forwardTo(child, process)
  } else if (trialRequested(process.env)) {
    const trial = await runTrial(process.env)
    for (const signal of SIGNALS)
      process.once(signal, () => {
        void trial.close().then(() => process.exit(0))
      })
  } else {
    const config = dataPlaneConfig(process.env)
    const plane = runDataPlane(config, process.env)
    await holdUntilStopped(
      plane,
      await serveDataPlane(plane, config.api),
      process
    )
  }
}
