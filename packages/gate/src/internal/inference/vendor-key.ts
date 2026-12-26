import type { DatabaseSync } from "node:sqlite"
import {
  validateGateInferenceKeyPrepare,
  validateGateInferenceKeyRemove,
  validateGateInferenceKeySet,
} from "@eido/schemas"
import type {
  GateAuditAction,
  GateControlPrepared,
  GateInferenceKeySaved,
  InferenceVendor,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import {
  controlApprovalChallenge,
  controlRefusal,
  endPreparedChanges,
  prepareControlApproval,
  withControlApproval,
} from "../control-approvals"
import type { ControlAuthorization } from "../control-approvals"
import type { Seen } from "../health/seen"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { Vault, VaultKey } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"

// Vendor API keys (#1056, ADR 0012 decision 6). To set one, the owner's passkey signs a payload
// naming the action and the vendor, the same ceremony as the connector secrets (#661,
// connector-secrets.ts). Removing one only closes something, so it takes no passkey (ADR 0023).
// The key is only in the request body: it goes to the gate vault and is never sent back, logged,
// or hashed into an audit row. Core never sees it; `outside.ts` and `models.ts` read it, per call.

export type InferenceKeyState = {
  db: DatabaseSync
  vault?: Vault
  webAuthn?: WebAuthnConfig
  /** What the vendor said to the old key is dropped with it. */
  seen?: Pick<Seen, "vendors">
}

/** The vault entry for a vendor's key. */
export function vendorKeyEntry(vendor: InferenceVendor): VaultKey {
  return { connector: `inference-${vendor}`, kind: "api_key", client: "read" }
}

const target = (vendor: InferenceVendor) => `inference_key:${vendor}`

/**
 * What the owner signs. The Gemini notice is part of it, so the device shows it and the passkey
 * covers it: the unpaid tier trains on input and lets reviewers read it, and the gate cannot
 * see which tier a key is on (ADR 0012, decision 9).
 */
function payload(vendor: InferenceVendor) {
  return {
    action: "inference.key.set",
    vendor,
    ...(vendor === "gemini"
      ? { notice: "use a billing-enabled (paid tier) key" }
      : {}),
  }
}

function audit(
  db: DatabaseSync,
  action: GateAuditAction,
  vendor: InferenceVendor,
  outcome: "approved" | "removed"
): number {
  return append(db, {
    actor: "owner",
    action,
    target: vendor,
    detailHash: payloadHash({ outcome }),
  }).seq
}

const REFUSED = () =>
  apiError(403, "verification_failed", "the passkey signature was refused")
const NO_VAULT = () =>
  apiError(503, "unavailable", "the gate has no vault configured")
const NO_WEBAUTHN = () =>
  apiError(503, "unavailable", "WebAuthn is unavailable")

/** Consumes the signed ceremony and audits the approval; throws when it does not verify. */
function approve(
  db: DatabaseSync,
  vendor: InferenceVendor,
  authorization: ControlAuthorization
): void {
  withControlApproval(
    db,
    "policy.set",
    target(vendor),
    payloadHash(payload(vendor)),
    authorization,
    () => ({
      result: undefined,
      auditSeq: audit(db, "inference.key.set", vendor, "approved"),
    })
  )
}

async function readJson(
  request: GateRequest
): Promise<{ ok: true; value: unknown } | { ok: false; reply: Reply }> {
  const body = await request.body()
  if (!body.ok)
    return {
      ok: false,
      reply: apiError(413, "invalid_request", "the body is over 1 MiB"),
    }
  try {
    const value: unknown = JSON.parse(body.text)
    return { ok: true, value }
  } catch {
    return {
      ok: false,
      reply: apiError(400, "invalid_request", "the body is not valid JSON"),
    }
  }
}

const BAD_BODY = (what: string) =>
  apiError(400, "invalid_request", `the request must contain ${what}`)

/** Prepare: the ceremony the passkey signs for setting one vendor's key. */
export async function prepareVendorKey(
  request: GateRequest,
  state: InferenceKeyState
): Promise<Reply> {
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceKeyPrepare(parsed.value)
  if (!checked.ok) return BAD_BODY("a vendor and an action")
  const { vendor } = checked.value
  const prepared = prepareControlApproval(
    state.db,
    "policy.set",
    target(vendor),
    payload(vendor)
  )
  const body: GateControlPrepared = {
    ...prepared,
    purpose: "policy.set",
    challenge: controlApprovalChallenge(prepared),
  }
  return { status: 200, body }
}

/**
 * Stores the key in the vault, only inside a verified, single-use passkey assertion over this
 * vendor's set ceremony. The ceremony is consumed first, so an unsigned request stores nothing.
 */
export async function setVendorKey(
  request: GateRequest,
  state: InferenceKeyState
): Promise<Reply> {
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceKeySet(parsed.value)
  if (!checked.ok) return BAD_BODY("a vendor, a key and authorization")
  if (state.vault === undefined) return NO_VAULT()
  if (state.webAuthn === undefined) return NO_WEBAUTHN()
  const { vendor, key, authorization } = checked.value
  try {
    approve(state.db, vendor, {
      config: state.webAuthn,
      request: authorization,
    })
  } catch (error) {
    return controlRefusal(error, REFUSED())
  }
  await state.vault.set(vendorKeyEntry(vendor), key)
  state.seen?.vendors.delete(vendor)
  const body: GateInferenceKeySaved = { vendor, action: "set" }
  return { status: 200, body }
}

/** Deletes the key from the vault, and ends a prepared change that would set it again. */
export async function removeVendorKey(
  request: GateRequest,
  state: InferenceKeyState
): Promise<Reply> {
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceKeyRemove(parsed.value)
  if (!checked.ok) return BAD_BODY("a vendor")
  if (state.vault === undefined) return NO_VAULT()
  const { vendor } = checked.value
  endPreparedChanges(state.db, "policy.set", target(vendor))
  await state.vault.delete(vendorKeyEntry(vendor))
  state.seen?.vendors.delete(vendor)
  audit(state.db, "inference.key.remove", vendor, "removed")
  const body: GateInferenceKeySaved = { vendor, action: "remove" }
  return { status: 200, body }
}
