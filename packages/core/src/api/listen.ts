import type { AddressInfo } from "node:net"
import type { KnownAccount } from "../connectors/accounts"
import type { IntentClient } from "@eido/gate"
import type {
  CoreApiConnectorSyncStatus,
  GateConnectorHealth,
  Logger,
} from "@eido/schemas"
import type { AskResult } from "../ask/types"
import type { ObligationStateStore } from "../ledger/obligation-state"
import type { ProfileStore } from "../profile/store"
import type { DocumentsDeps } from "./documents-route"
import type { ConversationStore } from "../conversation/store"
import type { KeyObject } from "node:crypto"
import { createCallerRole, createRoleGuard } from "./caller-role"
import type { AppleTargetsDeps } from "./apple-targets-route"
import type { FileFoldersDeps } from "./file-folders-route"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import type { ConfirmCardResolver } from "./confirm-card-route"
import type { PendingApprovals } from "./brief-route"
import type { Proposer } from "./proposal-route"
import type { ReplyDrafter } from "./reply-draft-route"
import type { SimpleFinAccountsDeps } from "./simplefin-accounts-route"
import type { SimpleFinSyncer } from "./simplefin-sync-route"
import type { VoiceTurner } from "./voice-turn-route"
import { createApiServer } from "./server"

// Core's API has no auth of its own: the tailnet is the trust boundary, and `tailscale serve`
// (#178) is the only way in from it. So core listens on loopback only, and answers only the
// Host headers it is given (DNS rebinding).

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
  /** Gate-owned read-only connector health projection for the Today page. */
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
  /** The Proton account behind `/connectors/send-from`. */
  sendFrom?: string
  ask?: (
    question: string,
    caller: { role: "owner" | "assistant" }
  ) => Promise<AskResult>
  /** The voice turn behind `POST /voice/turn`; unset without a local model. */
  voiceTurn?: VoiceTurner
  /** The drafter behind `POST /replies/draft`; unset without a local model. */
  draftReply?: ReplyDrafter
  /** The proposer behind `POST /proposals`; unset without a local model. */
  proposeFromText?: Proposer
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
  /**
   * The web app's role-assertion public key. Set: state-changing requests need an assertion
   * that grants the route's permission (ADR 0010). Unset: no caller check.
   */
  rolePublicKey?: KeyObject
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

/** Starts core's API on a loopback address and resolves once it is listening. */
export async function listenCoreApi(options: CoreApiOptions): Promise<CoreApi> {
  // The listen address carries the port, which is known only once the server listens. Until
  // then no Host is allowed, so nothing is answered with anything but 421.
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
      sendFrom: options.sendFrom,
      ask: options.ask,
      voiceTurn: options.voiceTurn,
      draftReply: options.draftReply,
      proposeFromText: options.proposeFromText,
      confirmCard: options.confirmCard,
      propose: options.propose,
      intentStatus: options.intentStatus,
      pendingApprovals: options.pendingApprovals,
      obligations: options.obligations,
      documents: options.documents,
      conversations: options.conversations,
      allowedHosts,
      basePath: options.basePath,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.rolePublicKey === undefined
        ? {}
        : {
            roleGuard: createRoleGuard(options.rolePublicKey),
            callerRole: createCallerRole(options.rolePublicKey),
          }),
    })
  let handler = handlerFor([])
  const server = createApiServer((request) => handler(request), options.log)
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
