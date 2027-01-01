import {
  validateGateRepinPrepare,
  validateGateRepinRequest,
} from "@eido/schemas"
import type { GateConnectorSettings, GateRepinResult } from "@eido/schemas"
import { plainAddress } from "../assistant/email-rules"
import { PROTON_CONNECTOR } from "../bridge/config"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { getConnectorHealth } from "../connector-health"
import { getConnectorState } from "../connectors"
import { MessagesReaderError } from "../messages/reader-client"
import type { MessagesReader } from "../messages/reader-client"
import { applyRepin, pinUpdate, prepareRepin } from "../repin"
import type { RepinRefusal } from "../repin"
import type { Clock } from "../sessions"
import { storedCredentials } from "../stored-credentials"
import { jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

/** How long the settings read waits for the Messages reader's status before calling it unreachable. */
export const MESSAGES_STATUS_TIMEOUT_MS = 3_000

/**
 * Why Messages can or cannot be read (#1248), from the reader's `status` op (ADR 0017): its build
 * hash and Full Disk Access flag only, never message content. A reader that does not answer in
 * time is unreachable, so a stuck socket never holds the Connections card for the reader's 30 s.
 */
type MessagesReaderState = NonNullable<GateConnectorSettings["messagesReader"]>

export async function messagesReaderState(
  reader: Pick<MessagesReader, "status"> | undefined,
  timeoutMs = MESSAGES_STATUS_TIMEOUT_MS
): Promise<MessagesReaderState> {
  if (reader === undefined) return "not_configured"
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<MessagesReaderState>((resolve) => {
    timer = setTimeout(() => resolve("unreachable"), timeoutMs)
  })
  const asked = reader.status().then<MessagesReaderState, MessagesReaderState>(
    (status) => (status.fullDiskAccess ? "ready" : "no_full_disk_access"),
    (error: unknown) =>
      error instanceof MessagesReaderError &&
      error.code === "no_full_disk_access"
        ? "no_full_disk_access"
        : "unreachable"
  )
  try {
    return await Promise.race([asked, late])
  } finally {
    clearTimeout(timer)
  }
}

export async function connectorSettings(
  state: PhoneState,
  now: Clock
): Promise<Reply> {
  const health = new Map(
    getConnectorHealth(state.db).map((connector) => [connector.name, connector])
  )
  const stored = await storedCredentials(state.vault)
  const protonAddress = plainAddress(state.bridge?.address ?? "")
  const connectors: GateConnectorSettings["connectors"] = state.db
    .prepare(
      "SELECT name, pinned_at, manifest_hash, last_success_at, account_email FROM connectors ORDER BY name"
    )
    .all()
    .map((row) => {
      const name = String(row["name"])
      const pinned = getConnectorState(state.db, name)
      const current = health.get(name)
      if (pinned === undefined || current === undefined) {
        throw new Error("stored connector state is incomplete")
      }
      const credentialStored = stored.connectors.get(name)
      const update = pinUpdate(state.db, name, reviewedManifest(state, name))
      return {
        name,
        enabled: pinned.enabled,
        pinnedAt: String(row["pinned_at"]),
        scopes: [...pinned.manifest.auth.scopes],
        health: current.health,
        consecutiveFailures: current.consecutiveFailures,
        ...(current.unavailable === undefined
          ? {}
          : { unavailable: current.unavailable }),
        ...(current.lastError === undefined
          ? {}
          : { lastError: current.lastError }),
        ...(current.nextAttemptAt === undefined
          ? {}
          : { nextAttemptAt: current.nextAttemptAt }),
        ...(typeof row["last_success_at"] === "string"
          ? { lastSuccessAt: row["last_success_at"] }
          : {}),
        manifestHash: String(row["manifest_hash"]),
        ...(credentialStored === undefined ? {} : { credentialStored }),
        ...(typeof row["account_email"] === "string" &&
        row["account_email"].length > 0
          ? { accountEmail: row["account_email"] }
          : name === PROTON_CONNECTOR && protonAddress !== undefined
            ? { accountEmail: protonAddress }
            : {}),
        ...(name === "gmail"
          ? {
              clientIdConfigured: state.google?.clientIds.gmail !== undefined,
            }
          : name === "drive"
            ? {
                clientIdConfigured: state.google?.clientIds.drive !== undefined,
              }
            : {}),
        ...(update === undefined ? {} : { update }),
        ...(pinned.drift === null || pinned.enabled
          ? {}
          : {
              drift: {
                added: [...pinned.drift.added],
                removed: [...pinned.drift.removed],
              },
            }),
      }
    })
  const googleRedirectUri = state.google?.redirectUri
  const googleTargets: GateConnectorSettings["googleTargets"] =
    state.google === undefined
      ? undefined
      : {
          gmail: {
            clientIdConfigured: state.google.clientIds.gmail !== undefined,
            ...stored.google("gmail"),
          },
          "gmail-read": {
            clientIdConfigured:
              state.google.clientIds["gmail-read"] !== undefined,
            ...stored.google("gmail-read"),
          },
          drive: {
            clientIdConfigured: state.google.clientIds.drive !== undefined,
            ...stored.google("drive"),
          },
        }
  const messagesReader = await messagesReaderState(state.messages)
  const body: GateConnectorSettings = {
    connectors,
    asOf: now().toISOString(),
    messagesReader,
    ...(googleRedirectUri === undefined ? {} : { googleRedirectUri }),
    ...(googleTargets === undefined ? {} : { googleTargets }),
  }
  return { status: 200, body }
}

const REPIN_REFUSALS = {
  not_found: [404, "not_found", "no such connector"],
  not_drifted: [409, "unavailable", "there is nothing new to review"],
  no_reviewed_manifest: [
    409,
    "unavailable",
    "no reviewed manifest is placed for this connector",
  ],
  invalid_manifest: [
    422,
    "invalid_request",
    "the reviewed manifest cannot replace the pin",
  ],
  mismatch: [
    409,
    "unavailable",
    "the reviewed manifest does not match the tools the server reports",
  ],
  changed: [
    409,
    "stale",
    "the reviewed manifest is no longer the one that was shown",
  ],
} as const satisfies Record<
  RepinRefusal,
  readonly [number, Parameters<typeof apiError>[1], string]
>

function reviewedManifest(state: PhoneState, connector: string): unknown {
  try {
    return state.reviewedManifest?.(connector)
  } catch {
    return undefined
  }
}

export async function repinPrepare(
  state: PhoneState,
  request: GateRequest,
  connector: string
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateRepinPrepare(body.value)
  if (!checked.ok) return invalid("a re-pin of what was shown", checked.errors)
  const result = prepareRepin(
    state.db,
    connector,
    reviewedManifest(state, connector),
    checked.value
  )
  if (!result.ok) {
    const [status, code, message] = REPIN_REFUSALS[result.code]
    return apiError(status, code, message)
  }
  return { status: 200, body: result.prepared }
}

export async function repinDecision(
  state: PhoneState,
  request: GateRequest,
  connector: string
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateRepinRequest(body.value)
  if (!checked.ok) return invalid("a re-pin request", checked.errors)
  const result = applyRepin(
    state.db,
    connector,
    reviewedManifest(state, connector),
    { config: state.webAuthn, request: checked.value }
  )
  if (!result.ok) {
    if (result.code === "stale") return apiError(409, "stale", result.message)
    if (result.code === "refused")
      return apiError(403, "verification_failed", "the re-pin was refused")
    const [status, code, message] = REPIN_REFUSALS[result.code]
    return apiError(status, code, message)
  }
  const done: GateRepinResult = { connector, manifestHash: result.manifestHash }
  return { status: 200, body: done }
}
