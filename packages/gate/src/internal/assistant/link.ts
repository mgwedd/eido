import { createHash, randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantLink } from "@eido/schemas"
import { append } from "../audit"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { Vault, VaultKey } from "../vault/vault"

// The agent token that links the gate to the remote assistant relay (#1186, ADR 0018). The
// owner asks for a new one from the Mac (`pnpm stack:gate assistant-link`); only the control
// socket, readable by the gate user alone, serves the route. The gate keeps the token in its
// vault and returns only its SHA-256, which the owner gives to the relay. Each call replaces
// the token, so a rotation is a new link and the old hash stops working at the relay.

export const ASSISTANT_LINK_PATH = "/assistant/link-token"

export const ASSISTANT_TOKEN_KEY: VaultKey = {
  connector: "assistant-relay",
  kind: "api_key",
  client: "read",
}

/** When the assistant last used a tool, from the activity log; undefined when it never has. */
export function lastToolCall(db: DatabaseSync): number | undefined {
  const row = db
    .prepare(
      "SELECT ts FROM audit_log WHERE action LIKE 'assistant.tool_call.%' ORDER BY seq DESC LIMIT 1"
    )
    .get()
  return row === undefined ? undefined : Date.parse(String(row["ts"]))
}

export function tokenSha256(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

export async function assistantLinkRoute(
  request: GateRequest,
  state: { db: DatabaseSync; vault?: Vault }
): Promise<Reply | undefined> {
  if (request.method !== "POST" || request.path !== ASSISTANT_LINK_PATH)
    return undefined
  if (state.vault === undefined)
    return apiError(503, "unavailable", "the gate has no vault configured")
  const token = randomBytes(32).toString("base64url")
  await state.vault.set(ASSISTANT_TOKEN_KEY, token)
  const hash = tokenSha256(token)
  append(state.db, {
    actor: "owner",
    action: "assistant.link_token.issued",
    target: ASSISTANT_TOKEN_KEY.connector,
    detailHash: createHash("sha256").update(hash, "utf8").digest("hex"),
  })
  const body: GateAssistantLink = { tokenSha256: hash }
  return { status: 201, body }
}
