import type { AddressInfo } from "node:net"
import type { KnownAccount } from "../connectors/accounts"
import type { IntentClient } from "@eido/gate"
import type {
  CoreApiConnectorSyncStatus,
  GateConnectorHealth,
  Logger,
} from "@eido/schemas"
import type { ObligationStateStore } from "../ledger/obligation-state"
import type { ProfileStore } from "../profile/store"
import type { DocumentsDeps } from "./documents-route"
import type { ConversationStore } from "../conversation/store"
import type { KeyObject } from "node:crypto"
import { createAdmission } from "./caller-role"
import type { GateSessions } from "./caller-role"
import type { AppleTargetsDeps } from "./apple-targets-route"
import type { FileFoldersDeps } from "./file-folders-route"
import { ACCESS_TRY_PATH } from "../access/try"
import type { CatchUpDeps } from "./catch-up-route"
import {
  createApiHandler,
  MAX_BODY_BYTES,
  MAX_TRY_BYTES,
  routePath,
} from "./handler"
import type { ApiDeps, ApiHandler } from "./handler"
import { ROUTINE_TRY_PATH } from "./routines-route"
import { UPLOADS_PATH } from "./upload-route"
import type { UploadsDeps } from "./upload-route"
import type { CollectionDeps } from "../collections/collections"
import { MAX_UPLOAD_BYTES } from "../uploads/uploads"
import type { ConfirmCardResolver } from "./confirm-card-route"
import type { PendingApprovals } from "./brief-route"
import type { MailDeps } from "./mail-route"
import type { TextsDeps } from "./texts-route"
import type { ReplyDrafter } from "./reply-draft-route"
import type { SimpleFinAccountsDeps } from "./simplefin-accounts-route"
import type { SimpleFinSyncer } from "./simplefin-sync-route"
import type { VoiceTurner } from "./voice-turn-route"
import type { CleanNamer } from "./clean-names-route"
import { createApiServer } from "./server"

// Core has no sign-in of its own: it checks one that the web app or the gate signed (caller-role.ts,
// ADR 0010). `tailscale serve` (#178) is the only way in from the tailnet, so core listens on
// loopback only, and answers only the Host headers it is given (DNS rebinding).

/** The only addresses core's API binds to. */
export const LOOPBACK_HOSTS = ["127.0.0.1", "::1"] as const
export type LoopbackHost = (typeof LOOPBACK_HOSTS)[number]

/** `value` as a loopback address; anything else (a LAN address, `0.0.0.0`, a name) throws. */
export function loopbackHost(value: string): LoopbackHost {
  const host = LOOPBACK_HOSTS.find((candidate) => candidate === value)
  if (host === undefined) {
    throw new Error(
      `core's API binds to 127.0.0.1 or ::1 only, not ${JSON.stringify(value)}`
    )
  }
  return host
}

// Each segment is unreserved characters, and never `.` or `..`.
const BASE_PATH = /^(\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)+$/

/** `value` as a base path: empty, or segments like `/api/core` with no trailing slash, `.` or `..`. */
export function basePath(value: string): string {
  if (value !== "" && !BASE_PATH.test(value)) {
    throw new Error(
      `the base path must look like /api/core, not ${JSON.stringify(value)}`
    )
  }
  return value
}

/** The Host header a client sends for the listen address. */
export function hostHeader(host: LoopbackHost, port: number): string {
  return host === "::1" ? `[::1]:${String(port)}` : `${host}:${String(port)}`
}

/** The listener's own Host appears once, even if configured as an extra allowed Host. */
export function withListenHost(
  listenHost: string,
  allowedHosts: readonly string[]
): string[] {
  return [
    listenHost,
    ...allowedHosts.filter((allowed) => allowed !== listenHost),
  ]
}

export type CoreApiOptions = {
  profile: ProfileStore
  /** Gate-owned read-only connector health projection for the My day card. */
  connectorHealth?: () => Promise<GateConnectorHealth["connectors"]>
  /** The Apple calendars and lists behind `/apple/targets`; unset when Apple is not configured. */
  appleTargets?: AppleTargetsDeps
  /** The folder listing behind `/files/folders`. */
  fileFolders?: FileFoldersDeps
  /** A SimpleFIN sync on request, behind `POST /connectors/simplefin/sync`; unset when SimpleFIN is not configured. */
  syncSimpleFin?: SimpleFinSyncer
  /** The SimpleFIN accounts and assignments routes; unset when SimpleFIN is not configured. */
  simplefinAccounts?: SimpleFinAccountsDeps
  /** Accounts the configured connectors have reported, behind `/connectors/accounts`. */
  connectorAccounts?: () => readonly KnownAccount[]
  /** Each connector's last sync outcome, behind `/connectors/sync-status`. */
  connectorSyncStatus?: () => CoreApiConnectorSyncStatus["connectors"]
  ask?: ApiDeps["ask"]
  /** The voice turn behind `POST /voice/turn`; unset without a local model. */
  voiceTurn?: VoiceTurner
  /** The name finder behind `POST /clean/names`. */
  cleanNames?: CleanNamer
  /** The drafter behind `POST /replies/draft`; unset without a local model. */
  draftReply?: ReplyDrafter
  /** The proposer behind `POST /proposals`; unset without a local model. */
  proposeFromText?: ApiDeps["proposeFromText"]
  /** What the owner told eido about how they like things, behind `/memories`. */
  memories?: ApiDeps["memories"]
  /** The resolver behind `POST /extractions/confirm-card`. */
  confirmCard?: ConfirmCardResolver
  propose?: IntentClient["propose"]
  intentStatus?: IntentClient["status"]
  /** How many approvals wait in the gate, for the latest morning brief (#40). */
  pendingApprovals?: PendingApprovals
  obligations?: ObligationStateStore
  /** The data DB behind `/documents`. */
  documents?: DocumentsDeps
  /** The conversation store behind `/conversations/search`. */
  conversations?: ConversationStore
  /** Told that the app reads its conversations, which it does when it opens. */
  onOpened?: ApiDeps["onOpened"]
  /** File uploads (#1302). Absent: no parser is configured, so `/uploads` is not served. */
  uploads?: UploadsDeps
  /** The Mail page's data and gate calls, behind `/mail` (#1425). */
  mail?: MailDeps
  /** The conversations that wait for the owner, behind `/texts`. */
  texts?: TextsDeps
  /** The catch-up, behind `/catch-up`. */
  catchUp?: CatchUpDeps
  /** The access test bench behind `POST /access/try`; unset without a local model. */
  tryAccess?: ApiDeps["tryAccess"]
  /** The owner's routines, behind `/routines` (ADR 0028). */
  routines?: ApiDeps["routines"]
  /** Which AIs outside eido core can ask, behind `GET /ask/readers`. */
  askReaders?: ApiDeps["askReaders"]
  /** The data DB behind `/collections` and `GET /conversations` (#1304). */
  collections?: CollectionDeps
  /**
   * The web app's role-assertion public key (ADR 0010). Unset: no role cookie is accepted, and
   * the gate's session is the only way in.
   */
  rolePublicKey?: KeyObject
  /**
   * The gate's sessions: a request whose `eido_web_session` still runs is the owner's when it has
   * no valid role cookie (#1330). With this and `rolePublicKey` both unset, nobody is let in.
   */
  sessions?: GateSessions
  host: LoopbackHost
  /** 0 picks a free port. */
  port: number
  basePath: string
  /** Host headers answered besides the listen address itself, such as the one serve forwards. */
  allowedHosts: readonly string[]
  /** Where each request's start, end and failure is logged under its trace id. */
  log?: Logger
}

export type CoreApi = {
  host: LoopbackHost
  port: number
  /** Every Host header answered: the listen address, then the configured ones. */
  allowedHosts: readonly string[]
  close: () => Promise<void>
}

/**
 * The body cap for a request, chosen from its method and path before any of the body is read:
 * an upload may carry up to 25 MiB, a try of access rules or of a routine 1 MiB, every other
 * request 64 KiB.
 */
export function requestBodyLimit(
  method: string,
  pathname: string,
  basePath: string
): number {
  const local = routePath(pathname, basePath)?.replace(/(.)\/$/, "$1")
  if (method === "POST" && local === UPLOADS_PATH) return MAX_UPLOAD_BYTES
  return method === "POST" &&
    (local === ACCESS_TRY_PATH || local === ROUTINE_TRY_PATH)
    ? MAX_TRY_BYTES
    : MAX_BODY_BYTES
}

/** Starts core's API on a loopback address and resolves once it is listening. */
export async function listenCoreApi(options: CoreApiOptions): Promise<CoreApi> {
  // The listen address carries the port, which is known only once the server listens. Until
  // then no Host is allowed, so nothing is answered with anything but 421.
  const admit = createAdmission(options)
  const { sessions } = options
  const handlerFor = (allowedHosts: readonly string[]): ApiHandler =>
    createApiHandler({
      profile: options.profile,
      connectorHealth: options.connectorHealth,
      appleTargets: options.appleTargets,
      fileFolders: options.fileFolders,
      syncSimpleFin: options.syncSimpleFin,
      simplefinAccounts: options.simplefinAccounts,
      connectorAccounts: options.connectorAccounts,
      connectorSyncStatus: options.connectorSyncStatus,
      ask: options.ask,
      voiceTurn: options.voiceTurn,
      cleanNames: options.cleanNames,
      draftReply: options.draftReply,
      proposeFromText: options.proposeFromText,
      confirmCard: options.confirmCard,
      propose: options.propose,
      intentStatus: options.intentStatus,
      pendingApprovals: options.pendingApprovals,
      obligations: options.obligations,
      documents: options.documents,
      conversations: options.conversations,
      ...(options.memories === undefined ? {} : { memories: options.memories }),
      onOpened: options.onOpened,
      ...(options.uploads === undefined ? {} : { uploads: options.uploads }),
      ...(options.mail === undefined ? {} : { mail: options.mail }),
      ...(options.texts === undefined ? {} : { texts: options.texts }),
      ...(options.catchUp === undefined ? {} : { catchUp: options.catchUp }),
      ...(options.tryAccess === undefined
        ? {}
        : { tryAccess: options.tryAccess }),
      ...(options.routines === undefined ? {} : { routines: options.routines }),
      ...(options.askReaders === undefined
        ? {}
        : { askReaders: options.askReaders }),
      ...(options.collections === undefined
        ? {}
        : { collections: options.collections }),
      allowedHosts,
      basePath: options.basePath,
      ...(options.log === undefined ? {} : { log: options.log }),
      admit,
      ...(sessions === undefined
        ? {}
        : {
            // No session is called this, so a gate that knows the question says that it has ended.
            gateOutdated: async () =>
              (await sessions.check("healthz")) === "outdated",
          }),
    })
  let handler = handlerFor([])
  const server = createApiServer(
    (request) => handler(request),
    options.log,
    undefined,
    (method, pathname) => requestBodyLimit(method, pathname, options.basePath)
  )
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, options.host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  // listen on a host and port always yields an AddressInfo, never a pipe name.
  const { port } = server.address() as AddressInfo
  const listenHost = hostHeader(options.host, port)
  const allowedHosts = withListenHost(listenHost, options.allowedHosts)
  handler = handlerFor(allowedHosts)
  return {
    host: options.host,
    port,
    allowedHosts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      }),
  }
}
