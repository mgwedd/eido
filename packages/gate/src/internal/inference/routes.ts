import type { DatabaseSync } from "node:sqlite"
import {
  INFERENCE_VENDOR_HOSTS,
  validateGateInferenceRoutesCompletion,
  validateGateInferenceRoutesRequest,
  validateInferenceVendor,
} from "@eido/schemas"
import type {
  GateInferenceCapabilities,
  GateInferenceRoutes,
  GateInferenceRoutesPrepared,
  InferenceVendor,
} from "@eido/schemas"
import { controlRefusal } from "../control-approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OwnerTableInvalid, SettingStale } from "../owner-table"
import { invalid } from "../phone/shared"
import type { Vault } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"
import {
  approvedInferenceRoutes,
  MAX_BUCKETS,
  MAX_ESCALATION_STEPS,
  prepareInferenceRoutes,
  PROTON_MAIL_VENDORS,
  REMOTE_ELIGIBLE_KINDS,
  setInferenceRoutes,
} from "./assignments"
import type { RemoteInference } from "./proxy"
import { passVendors } from "../pass/vendor-keys"
import {
  prepareVendorKey,
  removeVendorKey,
  setVendorKey,
  vendorKeyEntry,
} from "./vendor-key"

type InferenceRouteState = {
  db: DatabaseSync
  webAuthn?: WebAuthnConfig
  vault?: Vault
  inference?: RemoteInference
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
    const parsed: unknown = JSON.parse(body.text)
    return { ok: true, value: parsed }
  } catch {
    return {
      ok: false,
      reply: apiError(400, "invalid_request", "the body is not valid JSON"),
    }
  }
}

/**
 * `GET /inference/routes`: the approved bucket list, empty when none is stored. A stored list
 * that does not verify, or a control state that does not match, is refused as 503: the list is
 * never served from a database edited outside a signed ceremony. Carries no keys.
 */
export function getInferenceRoutes(db: DatabaseSync): Reply {
  try {
    const routes: GateInferenceRoutes = approvedInferenceRoutes(db)
    return { status: 200, body: routes }
  } catch {
    return apiError(
      503,
      "unavailable",
      "the inference routes cannot be verified"
    )
  }
}

/** The vendors the gate can call: the keys of the one host list, so they cannot drift from it. */
const VENDORS: readonly InferenceVendor[] = Object.keys(
  INFERENCE_VENDOR_HOSTS
).flatMap((name) => {
  const vendor = validateInferenceVendor(name)
  return vendor.ok ? [vendor.value] : []
})

/** The vendors that have a key, so the gate can call them. Throws when the vault cannot be read. */
export async function vendorsWithKey(
  state: Pick<InferenceRouteState, "db" | "vault">
): Promise<ReadonlySet<InferenceVendor>> {
  // A vendor read from the password manager has a key when the owner signed where it is (ADR 0021).
  const keyed = new Set(passVendors(state.db))
  for (const vendor of VENDORS)
    if (
      state.vault !== undefined &&
      (await state.vault.get(vendorKeyEntry(vendor))) !== undefined
    )
      keyed.add(vendor)
  return keyed
}

/**
 * `GET /inference/capabilities` (phone listener with a session, and the data listener for the
 * settings toolkit's read tool): what the settings page may offer.
 * The remote-eligible kinds and vendors come from code, the limits are the schema's, and `keys`
 * says only whether each vendor has a key in the vault. A key is read to answer that and is
 * never put in the reply. A vault that cannot be read (locked keychain) is 503, not "no key".
 */
export async function getInferenceCapabilities(
  state: Pick<InferenceRouteState, "db" | "vault">
): Promise<Reply> {
  try {
    const keyed = await vendorsWithKey(state)
    const keys = VENDORS.map((vendor) => ({ vendor, set: keyed.has(vendor) }))
    const body: GateInferenceCapabilities = {
      remoteEligibleKinds: [...REMOTE_ELIGIBLE_KINDS],
      vendors: [...VENDORS],
      protonMailVendors: [...PROTON_MAIL_VENDORS],
      keys,
      maxBuckets: MAX_BUCKETS,
      maxEscalationSteps: MAX_ESCALATION_STEPS,
    }
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the vendor keys cannot be checked")
  }
}

/**
 * Prepare: the ceremony the passkey signs over the whole replacement list, made from the list that
 * is in force.
 */
export async function prepareInferenceRoutesRoute(
  request: GateRequest,
  state: InferenceRouteState
): Promise<Reply> {
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateInferenceRoutesRequest(parsed.value)
  if (!checked.ok)
    return invalid("inference routes and what they replace", checked.errors)
  try {
    const { routes, replaces } = checked.value
    const prepared = prepareInferenceRoutes(state.db, routes, replaces)
    const body: GateInferenceRoutesPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "inference-routes",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      routes: prepared.value,
    }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    if (error instanceof SettingStale)
      return apiError(409, "stale", error.message)
    return apiError(
      503,
      "unavailable",
      "the inference routes could not be prepared"
    )
  }
}

/**
 * Complete: stores the list only inside a verified, single-use `policy.set` passkey assertion
 * over exactly this list. A refusal stores nothing and leaves the stored list as it was.
 */
export async function completeInferenceRoutesRoute(
  request: GateRequest,
  state: InferenceRouteState
): Promise<Reply> {
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  const completion = validateGateInferenceRoutesCompletion(parsed.value)
  if (!completion.ok)
    return apiError(
      400,
      "invalid_request",
      "the request must contain routes and authorization"
    )
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    setInferenceRoutes(state.db, completion.value.routes, {
      config: state.webAuthn,
      request: completion.value.authorization,
    })
    return { status: 200, body: { saved: true } }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    return controlRefusal(
      error,
      apiError(
        409,
        "already_decided",
        "the inference routes approval was refused"
      )
    )
  }
}

/**
 * `POST /inference/remote`: one model call to a vendor, decided and audited by the gate
 * (proxy.ts). A body that is not JSON is refused before the proxy sees it.
 */
async function remoteRoute(
  request: GateRequest,
  state: InferenceRouteState
): Promise<Reply> {
  if (state.inference === undefined)
    return apiError(503, "unavailable", "remote inference is not configured")
  const parsed = await readJson(request)
  if (!parsed.ok) return parsed.reply
  return state.inference(parsed.value)
}

/**
 * The `/inference/` prefix. The data-plane socket serves the approved list (core reads it
 * before each remote decision), the capabilities (the settings toolkit reads them) and the remote
 * call. The control listener serves the signed
 * changes, the bucket list and the vendor keys: the phone listener serves the bucket and key handlers
 * behind a session (phone-routes.ts).
 */
export async function inferenceRoute(
  request: GateRequest,
  state: InferenceRouteState,
  listener: "data" | "control"
): Promise<Reply | undefined> {
  if (listener === "data") {
    if (request.method === "GET" && request.path === "/inference/routes")
      return getInferenceRoutes(state.db)
    if (request.method === "GET" && request.path === "/inference/capabilities")
      return getInferenceCapabilities(state)
    if (request.method === "POST" && request.path === "/inference/remote")
      return remoteRoute(request, state)
    return undefined
  }
  if (request.method !== "POST") return undefined
  if (request.path === "/inference/keys/prepare")
    return prepareVendorKey(request, state)
  if (request.path === "/inference/keys/set")
    return setVendorKey(request, state)
  if (request.path === "/inference/keys/remove")
    return removeVendorKey(request, state)
  if (request.path === "/inference/routes/prepare")
    return prepareInferenceRoutesRoute(request, state)
  if (request.path === "/inference/routes/complete")
    return completeInferenceRoutesRoute(request, state)
  return undefined
}
