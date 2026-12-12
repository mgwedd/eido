import type { DatabaseSync } from "node:sqlite"
import {
  validateGateSettingsToolsCompletion,
  validateGateToolCallAuditRequest,
} from "@eido/schemas"
import type {
  GateAuditRecordResult,
  GateSettingsTools,
  GateSettingsToolsPrepared,
  GateSettingsView,
} from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { getConnectorHealth } from "./connector-health"
import { getConnectorState } from "./connectors"
import { listPasskeys } from "./credentials"
import { supervisorFailure } from "./admin-routes"
import { apiError } from "./http"
import type { GateRequest, Reply } from "./http"
import { permissionTiers } from "./policy"
import { unpinnedReviewed } from "./repin"
import { jsonBody } from "./phone/shared"
import type { Policy } from "./policy"
import {
  approvedSettingsTools,
  prepareSettingsTools,
  setSettingsTools,
  SettingsToolsInvalid,
} from "./settings-tools"
import { modelProfilesView } from "./settings-models"
import { stackSettingsView } from "./settings-stack"
import type { SupervisorClient } from "./supervisor-client"
import type { WebAuthnConfig } from "./webauthn"

// The settings toolkit's gate side (ADR 0015). The data plane serves core a content-free view of
// the settings the toolkit may read, the signed tool-limit table, and one audit row per tool
// call. The phone listener serves the signed ceremony that changes the table. Nothing here takes
// or returns a secret, a credential id, an account or an error text.

type SettingsState = {
  db: DatabaseSync
  policy: Policy
  /** The stack supervisor; absent outside the stack, so `GET /settings/stack` answers 503. */
  supervisor?: SupervisorClient
  /** The owner's placed reviewed manifest for a connector; undefined when none is placed. */
  reviewedManifest?: (connector: string) => unknown
  /** The connector names with a reviewed manifest placed; none when undefined. */
  reviewedManifests?: () => string[]
}

/**
 * `GET /settings/tools`: the approved tool-limit table, empty when none is stored. A stored table
 * that does not verify is 503, so core falls back to reads only instead of trusting it.
 */
export function getSettingsTools(db: DatabaseSync): Reply {
  try {
    const table: GateSettingsTools = approvedSettingsTools(db)
    return { status: 200, body: table }
  } catch {
    return apiError(503, "unavailable", "the tool limits cannot be verified")
  }
}

/**
 * `GET /settings/stack`: which stack settings are set, and the value of those that are a port,
 * flag, count, time or fixed word. The gate asks the supervisor; core never reaches it (ADR 0009
 * decision 6). A supervisor that does not answer is 503, with none of its text.
 */
export async function getSettingsStack(
  supervisor: SupervisorClient | undefined
): Promise<Reply> {
  if (supervisor === undefined)
    return apiError(
      503,
      "supervisor_unavailable",
      "the stack supervisor is not answering"
    )
  try {
    return { status: 200, body: stackSettingsView(await supervisor.settings()) }
  } catch (error) {
    return supervisorFailure(error)
  }
}

/**
 * `GET /settings/models`: the local model profiles by id, size and disk check, from the
 * supervisor. The same rules as `GET /settings/stack`: only the gate asks, and a supervisor that
 * does not answer is 503 with none of its text.
 */
export async function getSettingsModels(
  supervisor: SupervisorClient | undefined
): Promise<Reply> {
  if (supervisor === undefined)
    return apiError(
      503,
      "supervisor_unavailable",
      "the stack supervisor is not answering"
    )
  try {
    return { status: 200, body: modelProfilesView(await supervisor.models()) }
  } catch (error) {
    return supervisorFailure(error)
  }
}

/** The connectors without account, error text or manifest: name, state, health and drift names. */
function connectorView(db: DatabaseSync): GateSettingsView["connectors"] {
  return getConnectorHealth(db).flatMap((current) => {
    const stored = getConnectorState(db, current.name)
    if (stored === undefined) return []
    return [
      {
        name: current.name,
        enabled: stored.enabled,
        health: current.health,
        ...(stored.drift === null || stored.enabled
          ? {}
          : {
              drift: {
                added: [...stored.drift.added],
                removed: [...stored.drift.removed],
              },
            }),
      },
    ]
  })
}

/**
 * The reviewed manifests of connectors never pinned, by name and tool names only: what a first
 * pin proposal may name. Scopes and the manifest itself stay on the Mac. A reader that fails
 * lists nothing.
 */
function unpinnedView(state: SettingsState): GateSettingsView["unpinned"] {
  try {
    const listed = unpinnedReviewed(
      state.db,
      state.reviewedManifests?.() ?? [],
      (name) => state.reviewedManifest?.(name)
    )
      .slice(0, 50)
      .map(({ name, operations }) => ({ name, operations }))
    return listed.length === 0 ? undefined : listed
  } catch {
    return undefined
  }
}

/** Enrolled passkeys and device keys: kind, enrolment time and whether revoked; no fingerprint. */
function deviceView(db: DatabaseSync): GateSettingsView["devices"] {
  return listPasskeys(db).map((entry) => ({
    kind: entry.kind ?? "passkey",
    createdAt: entry.createdAt,
    revoked: entry.revokedAt !== null,
  }))
}

function pushCount(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM push_subscriptions WHERE revoked_at IS NULL"
    )
    .get()
  return Number(row?.["n"] ?? 0)
}

/** `GET /settings`: the content-free view the toolkit's read tools answer from. */
export function getSettingsView(state: SettingsState): Reply {
  let tools: GateSettingsTools
  try {
    tools = approvedSettingsTools(state.db)
  } catch {
    return apiError(503, "unavailable", "the tool limits cannot be verified")
  }
  const unpinned = unpinnedView(state)
  const body: GateSettingsView = {
    connectors: connectorView(state.db),
    ...(unpinned === undefined ? {} : { unpinned }),
    permissions: permissionTiers(state.db, state.policy),
    devices: deviceView(state.db),
    pushSubscriptions: pushCount(state.db),
    tools,
  }
  return { status: 200, body }
}

/**
 * `POST /audit/tool-call`: one settings toolkit call, recorded as `settings.tool_call.<outcome>`.
 * The row's target is the tool name; its detail hashes the tool, outcome and request id. No
 * argument, value or model text is accepted, so none can reach the log.
 */
export async function toolCallAuditRoute(
  request: GateRequest,
  db: DatabaseSync
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateToolCallAuditRequest(parsed.value)
  if (!checked.ok)
    return apiError(
      400,
      "invalid_request",
      "the body is not a tool call audit entry"
    )
  const { tool, outcome, requestId } = checked.value
  const { seq } = append(db, {
    actor: "data-plane",
    action: `settings.tool_call.${outcome}`,
    target: tool,
    detailHash: payloadHash({ tool, outcome, requestId }),
  })
  const result: GateAuditRecordResult = { seq }
  return { status: 201, body: result }
}

/** The data plane's settings routes, or undefined when the request is not one of them. */
export async function settingsDataRoute(
  request: GateRequest,
  state: SettingsState
): Promise<Reply | undefined> {
  if (request.method === "GET" && request.path === "/settings")
    return getSettingsView(state)
  if (request.method === "GET" && request.path === "/settings/tools")
    return getSettingsTools(state.db)
  if (request.method === "GET" && request.path === "/settings/stack")
    return getSettingsStack(state.supervisor)
  if (request.method === "GET" && request.path === "/settings/models")
    return getSettingsModels(state.supervisor)
  if (request.method === "POST" && request.path === "/audit/tool-call")
    return toolCallAuditRoute(request, state.db)
  return undefined
}

/** Phone listener prepare: parses the whole replacement table and returns the ceremony to sign. */
export async function prepareSettingsToolsRoute(
  request: GateRequest,
  state: { db: DatabaseSync }
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    const prepared = prepareSettingsTools(state.db, parsed.value)
    const body: GateSettingsToolsPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "settings-tools",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      table: prepared.table,
    }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof SettingsToolsInvalid)
      return apiError(400, "invalid_request", error.message)
    return apiError(503, "unavailable", "the tool limits could not be prepared")
  }
}

/**
 * Phone listener complete: stores the table only inside a verified, single-use `policy.set`
 * passkey assertion over exactly this table. A refusal stores nothing.
 */
export async function completeSettingsToolsRoute(
  request: GateRequest,
  state: { db: DatabaseSync; webAuthn?: WebAuthnConfig }
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const completion = validateGateSettingsToolsCompletion(parsed.value)
  if (!completion.ok)
    return apiError(
      400,
      "invalid_request",
      "the request must contain table and authorization"
    )
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    setSettingsTools(state.db, completion.value.table, {
      config: state.webAuthn,
      request: completion.value.authorization,
    })
    return { status: 200, body: { saved: true } }
  } catch (error) {
    if (error instanceof SettingsToolsInvalid)
      return apiError(400, "invalid_request", error.message)
    return apiError(
      409,
      "already_decided",
      "the tool limits approval was refused"
    )
  }
}
