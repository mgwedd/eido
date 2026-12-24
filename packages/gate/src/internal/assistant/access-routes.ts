import type { DatabaseSync } from "node:sqlite"
import {
  DEFAULT_ASSISTANT_SURFACES,
  validateGateAssistantAccessCompletion,
} from "@eido/schemas"
import type {
  AssistantSurface,
  GateAssistantAccessPrepared,
  GateAssistantAccessSaved,
  GateAssistantAccessView,
} from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { jsonBody } from "../phone/shared"
import type { WebAuthnConfig } from "../webauthn"
import {
  AssistantAccessInvalid,
  assistantAccessView,
  prepareAssistantAccess,
  setAssistantAccess,
} from "./access"

// The phone listener's side of the assistant connector's access table (ADR 0019): the same signed
// policy.set ceremony as the settings toolkit's limits (ADR 0015), with the whole table as the
// payload. The view names each tool and its access; it holds no content from any connector.

type AccessState = {
  db: DatabaseSync
  /**
   * The Mac-local ceiling (EIDO_ASSISTANT_SURFACES); the most the table can turn on. Absent before a
   * relay is set: the list then shows what will hold once it is, since the owner chooses first.
   */
  assistantSurfaces?: readonly AssistantSurface[]
}

/** `GET /assistant/access`: every tool, its default and what the connector offers now. */
export function getAssistantAccess(state: AccessState): Reply {
  try {
    const body: GateAssistantAccessView = assistantAccessView(
      state.db,
      state.assistantSurfaces ?? DEFAULT_ASSISTANT_SURFACES
    )
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the assistant access cannot be read")
  }
}

/** `POST /assistant/access/prepare`: parses the whole replacement table and returns the ceremony. */
export async function prepareAssistantAccessRoute(
  request: GateRequest,
  state: { db: DatabaseSync }
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    const prepared = prepareAssistantAccess(state.db, parsed.value)
    const body: GateAssistantAccessPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "assistant-access",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      table: prepared.table,
    }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof AssistantAccessInvalid)
      return apiError(400, "invalid_request", error.message)
    return apiError(
      503,
      "unavailable",
      "the assistant access could not be prepared"
    )
  }
}

/**
 * `POST /assistant/access/complete`: stores the table only inside a verified, single-use
 * `policy.set` passkey assertion over exactly this table. A refusal stores nothing.
 */
export async function completeAssistantAccessRoute(
  request: GateRequest,
  state: { db: DatabaseSync; webAuthn?: WebAuthnConfig }
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const completion = validateGateAssistantAccessCompletion(parsed.value)
  if (!completion.ok)
    return apiError(
      400,
      "invalid_request",
      "the request must contain table and authorization"
    )
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    setAssistantAccess(state.db, completion.value.table, {
      config: state.webAuthn,
      request: completion.value.authorization,
    })
    const body: GateAssistantAccessSaved = { saved: true }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof AssistantAccessInvalid)
      return apiError(400, "invalid_request", error.message)
    return apiError(
      409,
      "already_decided",
      "the assistant access approval was refused"
    )
  }
}
