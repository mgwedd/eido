import type { DatabaseSync } from "node:sqlite"
import type { InferenceVendor } from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { jsonBody } from "../phone/shared"
import type { Vault } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"
import { getInferenceCapabilities } from "./models"
import type { OutsideInference } from "./outside"
import { prepareVendorKey, removeVendorKey, setVendorKey } from "./vendor-key"

type InferenceRouteState = {
  db: DatabaseSync
  webAuthn?: WebAuthnConfig
  vault?: Vault
  vendorKey?: (vendor: InferenceVendor) => Promise<string | undefined>
  outside?: OutsideInference
}

/**
 * `POST /inference/outside`: one question to one AI outside eido, decided and audited by the gate
 * (outside.ts). A body that is not JSON is refused before it is read as a question.
 */
async function outsideRoute(
  request: GateRequest,
  state: InferenceRouteState
): Promise<Reply> {
  if (state.outside === undefined)
    return apiError(503, "unavailable", "outside models are not configured")
  const parsed = await jsonBody(request)
  return parsed.ok ? state.outside(parsed.value, request.closed) : parsed.reply
}

/**
 * The `/inference/` prefix. The data-plane socket serves what core needs to ask: which providers
 * have a key and a model, and the outside call. The control listener serves the vendor keys. The
 * phone listener serves the keys and the models behind a session (phone-routes.ts).
 */
export async function inferenceRoute(
  request: GateRequest,
  state: InferenceRouteState,
  listener: "data" | "control"
): Promise<Reply | undefined> {
  if (listener === "data") {
    if (request.method === "GET" && request.path === "/inference/capabilities")
      return getInferenceCapabilities(state)
    if (request.method === "POST" && request.path === "/inference/outside")
      return outsideRoute(request, state)
    return undefined
  }
  if (request.method !== "POST") return undefined
  if (request.path === "/inference/keys/prepare")
    return prepareVendorKey(request, state)
  if (request.path === "/inference/keys/set")
    return setVendorKey(request, state)
  if (request.path === "/inference/keys/remove")
    return removeVendorKey(request, state)
  return undefined
}
