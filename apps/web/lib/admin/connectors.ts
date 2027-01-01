import {
  validateGateBridgePin,
  validateGateConnectorHealth,
  validateGateConnectorRemoved,
  validateGateGoogleConnectPrepared,
  validateGateGoogleConnectStarted,
  type GateConnectorHealth,
  type GateConnectorRemoved,
  type GateControlPrepared,
  type GateGoogleConnectPrepared,
} from "@eido/schemas"
import { shortHash } from "@/lib/approval/challenge"
import {
  checkPrepared,
  prepareControl,
  submitControl,
  type PrepareOutcome,
  type SubmitOutcome,
} from "@/lib/admin/control"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { displayName } from "@/lib/connectors"
import type { ThingParams } from "@/lib/things"

/** The connector ids the gate's Admin routes name. */
export const PROTON = "proton-mail"
export const SIMPLEFIN = "simplefin"

export type GoogleTarget = "gmail" | "gmail-read" | "drive"

/** The client each Google target signs in with, as the gate derives the payload from it. */
const GOOGLE_TARGETS: Readonly<
  Record<
    GoogleTarget,
    {
      connector: string
      client: string
      /** What the sign-in lets eido do, in the owner's words. */
      lets: string
    }
  >
> = {
  gmail: {
    connector: "gmail",
    client: "write",
    lets: "Read, sort and send your mail",
  },
  "gmail-read": { connector: "gmail", client: "read", lets: "Read your mail" },
  drive: { connector: "drive", client: "read", lets: "Read your files" },
}

/** One change as the prompt shows it before the passkey. */
export type SignedChange = {
  action: string
  /** What it does, in the owner's words. Everything the owner has to weigh is here. */
  fields: readonly (readonly [string, string])[]
  /** The exact values behind it, one press away beside the fingerprint of what is signed. */
  details?: readonly (readonly [string, string])[]
  payloadHash: string
}

/** What `useAdmin().signed` is; passed in so this module holds no React. */
export type Signer = <T>(
  change: SignedChange,
  send: () => Promise<SubmitOutcome<T>>
) => Promise<SubmitOutcome<T>>

/** What `useAdmin().tapped` is: the same for a change that only takes something away. */
export type Tapper = <T>(
  change: {
    action: string
    fields: readonly (readonly [string, string])[]
  },
  send: () => Promise<GateOutcome<T>>
) => Promise<SubmitOutcome<T>>

/** What one secret or sign-in attempt came to, as the secret field announces it. */
export type SecretResult =
  | { kind: "sealed"; message?: string }
  | { kind: "refused" }
  | { kind: "failed"; reason: string }
  | { kind: "cancelled" }
  | { kind: "invalid"; message: string }

/** The reason the gate gave, in words, for the codes these routes answer with. */
const REFUSAL_REASONS: Readonly<Record<string, string>> = {
  pin_mismatch: "another Bridge certificate pin is set on the Mac",
  certificate_mismatch:
    "the exported Bridge certificate does not match that pin",
  invalid_request: "that value was not accepted",
  invalid_setup_token:
    "that is not a SimpleFIN setup token; paste the token from beta-bridge.simplefin.org, not an access URL",
  claim_failed:
    "SimpleFIN did not hand over the access URL; the token may be spent",
  client_secret_required: "there is no client secret for this client",
  supervisor_unavailable: "the stack supervisor is not available",
  unavailable: "eido cannot do this right now",
}

type Failed = Extract<SecretResult, { kind: "failed" | "refused" }>

/** Turns any outcome that is not a success into the result the field shows. */
function failure(
  outcome: Exclude<
    GateOutcome<unknown> | PrepareOutcome | SubmitOutcome<unknown>,
    { kind: "ok" } | { kind: "cancelled" }
  >
): Failed {
  switch (outcome.kind) {
    case "unreachable":
      return { kind: "failed", reason: "no answer from your Mac" }
    case "expired":
      return { kind: "failed", reason: "the sign-in ended" }
    case "step-up":
      return { kind: "failed", reason: "it needs your passkey again" }
    case "invalid":
      return { kind: "failed", reason: "eido's answer could not be read" }
    case "mismatch":
      return {
        kind: "failed",
        reason: "eido prepared another change, so nothing was signed",
      }
    case "refused":
      if (outcome.code === "verification_failed") return { kind: "refused" }
      // The gate's own words for why it cannot (no Bridge settings, no vault, no Google client), or
      // why it has to be asked again.
      if (
        (outcome.code === "unavailable" || outcome.code === "stale") &&
        outcome.message !== undefined
      )
        return { kind: "failed", reason: outcome.message }
      return {
        kind: "failed",
        reason:
          REFUSAL_REASONS[outcome.code] ?? `eido refused it (${outcome.code})`,
      }
  }
}

/** A failure in words, without the field's "type it again" tail. */
function reasonOf(outcome: Parameters<typeof failure>[0]): string {
  const result = failure(outcome)
  return result.kind === "refused"
    ? "your passkey was not accepted"
    : result.reason
}

/** Why a result that did not work, in words for a sentence of its own. */
export function resultReason(result: SecretResult): string {
  switch (result.kind) {
    case "refused":
      return "your passkey was not accepted"
    case "failed":
      return result.reason
    case "invalid":
      return result.message
    default:
      return ""
  }
}

/** The SHA-256 pin as the gate wants it: lowercase hex, with colons and spaces dropped. */
export function normalizePin(text: string): string {
  return text.replace(/[\s:]/g, "").toLowerCase()
}

export const isPin = (pin: string): boolean => /^[0-9a-f]{64}$/.test(pin)

const BAD_PIN = "The certificate pin must be 64 hex characters (SHA-256)."

/**
 * Seals the Bridge password. Prepares and checks the change, shows it for signing, and on Sign
 * posts the password, which is read from its field only at that moment.
 */
export async function sealBridgePassword(
  signed: Signer,
  pinText: string,
  read: () => string
): Promise<SecretResult> {
  const pin = normalizePin(pinText)
  if (!isPin(pin)) return { kind: "invalid", message: BAD_PIN }
  const prepared = await prepareControl({
    preparePath: "/admin/secrets/bridge/prepare",
    prepareBody: { certificateSha256: pin },
    target: `connector_secret:${PROTON}`,
    payload: {
      action: "connector.secret.set",
      connector: PROTON,
      certificateSha256: pin,
    },
  })
  if (prepared.kind !== "ok") return failure(prepared)
  const sent = await signed(
    {
      action: "Save the Bridge password",
      fields: [
        ["Connection", displayName(PROTON)],
        ["Certificate pin", shortHash(pin)],
      ],
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/admin/secrets/bridge",
        validateGateConnectorHealth,
        () => ({ certificateSha256: pin, password: read() })
      )
  )
  return sent.kind === "ok" ? { kind: "sealed" } : settle(sent)
}

/** The pin change alone: it deletes the stored Bridge password and sends nothing secret. */
export async function changeBridgePin(
  signed: Signer,
  pinText: string
): Promise<SecretResult> {
  const pin = normalizePin(pinText)
  if (!isPin(pin)) return { kind: "invalid", message: BAD_PIN }
  const prepared = await prepareControl({
    preparePath: "/admin/secrets/bridge-pin/prepare",
    prepareBody: { certificateSha256: pin },
    target: `connector_pin:${PROTON}`,
    payload: {
      action: "connector.pin.set",
      connector: PROTON,
      certificateSha256: pin,
    },
  })
  if (prepared.kind !== "ok") return failure(prepared)
  const sent = await signed(
    {
      action: "Change the Bridge certificate pin",
      fields: [
        ["Connection", displayName(PROTON)],
        ["Certificate pin", shortHash(pin)],
        ["Effect", "Deletes the stored Bridge password"],
      ],
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/admin/secrets/bridge-pin",
        validateGateBridgePin,
        () => ({
          certificateSha256: pin,
        })
      )
  )
  return sent.kind === "ok"
    ? {
        kind: "sealed",
        message:
          "Pin changed and the stored Bridge password deleted. Restart eido on the Mac, then enter the password again.",
      }
    : settle(sent)
}

/** Claims and seals the SimpleFIN setup token, read from its field only when sent. */
export async function sealSimpleFin(
  signed: Signer,
  read: () => string
): Promise<SecretResult> {
  const prepared = await prepareControl({
    preparePath: "/admin/secrets/simplefin/prepare",
    target: `connector_secret:${SIMPLEFIN}`,
    payload: { action: "connector.secret.set", connector: SIMPLEFIN },
  })
  if (prepared.kind !== "ok") return failure(prepared)
  const sent = await signed(
    {
      action: "Save the SimpleFIN setup token",
      fields: [["Connection", displayName("simplefin")]],
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/admin/secrets/simplefin",
        validateGateConnectorHealth,
        () => ({ setupToken: read() })
      )
  )
  return sent.kind === "ok" ? { kind: "sealed" } : settle(sent)
}

/** The connectors that take no credential and connect from their card: Things and Apple. */
export const THINGS = "things"
export const APPLE = "apple-eventkit"
export type NoCredentialConnector = typeof THINGS | typeof APPLE

/** What one Connect attempt came to: the connector's health after the gate checked it, or why not. */
export type ConnectResult =
  | { kind: "connected"; health: GateConnectorHealthRow }
  | Exclude<SecretResult, { kind: "sealed" } | { kind: "invalid" }>

type GateConnectorHealthRow = GateConnectorHealth["connectors"][number]

/**
 * Turns on Things or Apple Calendar: the gate pins the connector from its
 * reviewed manifest if needed, turns it on and checks it, as `connect things|apple-eventkit` does.
 */
export async function connectNoCredential(
  signed: Signer,
  id: NoCredentialConnector
): Promise<ConnectResult> {
  const path = `/admin/connectors/${id}/connect`
  const prepared = await prepareControl({
    preparePath: `${path}/prepare`,
    target: `connector_enable:${id}`,
    payload: { action: "connector.enable", connector: id },
  })
  if (prepared.kind !== "ok") return failure(prepared)
  const sent = await signed(
    {
      action: `Connect ${displayName(id)}`,
      fields: [["Connection", displayName(id)]],
      payloadHash: prepared.value.payloadHash,
    },
    () => submitControl(prepared.value, path, validateGateConnectorHealth)
  )
  if (sent.kind === "cancelled") return { kind: "cancelled" }
  // The gate's own words for why the check could not run: no probe, no reviewed manifest, drift.
  if (
    sent.kind === "refused" &&
    sent.code !== "verification_failed" &&
    sent.message !== undefined
  )
    return { kind: "failed", reason: sent.message }
  if (sent.kind !== "ok") return failure(sent)
  const health = sent.value.connectors.find((row) => row.name === id)
  return health === undefined
    ? { kind: "failed", reason: "eido's answer could not be read" }
    : { kind: "connected", health }
}

function settle(
  sent: Exclude<SubmitOutcome<unknown>, { kind: "ok" }>
): SecretResult {
  return sent.kind === "cancelled" ? { kind: "cancelled" } : failure(sent)
}

/** The two Google prepare results: the ceremony and whether a client secret is still needed. */
export type GooglePrepare =
  | {
      kind: "ready"
      prepared: GateControlPrepared
      clientSecretStored: boolean
    }
  | { kind: "failed"; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** The four fields of a Google sign-in payload, or undefined when the text is anything else. */
function googlePayload(
  text: string
):
  | { action: string; connector: string; client: string; clientId: string }
  | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(payload)) return undefined
  if (
    Object.keys(payload).sort().join(",") !== "action,client,clientId,connector"
  )
    return undefined
  const { action, client, clientId, connector } = payload
  if (
    typeof action !== "string" ||
    typeof client !== "string" ||
    typeof clientId !== "string" ||
    typeof connector !== "string"
  )
    return undefined
  return { action, client, clientId, connector }
}

/**
 * Checks on this device what it can of a Google sign-in ceremony. The client id is the gate's
 * and the device cannot know it in advance, so the payload must be exactly the four known keys
 * with action, connector and client as this target requires, and any client id; the target, the
 * payload hash and the challenge are then checked as for every signed change.
 */
export async function checkGoogleApproval(
  approval: GateControlPrepared,
  target: GoogleTarget
): Promise<boolean> {
  const payload = googlePayload(approval.payload)
  if (payload === undefined) return false
  const want = GOOGLE_TARGETS[target]
  if (
    payload.action !== "connector.oauth.start" ||
    payload.connector !== want.connector ||
    payload.client !== want.client ||
    payload.clientId === ""
  )
    return false
  return checkPrepared(approval, {
    target: `connector_oauth:${target}`,
    payload,
  })
}

/** Asks the gate for a Google sign-in ceremony and checks it on this device. */
export async function prepareGoogle(
  target: GoogleTarget
): Promise<GooglePrepare> {
  const outcome: GateOutcome<GateGoogleConnectPrepared> = await callGate(
    "/admin/connectors/google/prepare",
    validateGateGoogleConnectPrepared,
    { method: "POST", body: { target } }
  )
  if (outcome.kind !== "ok")
    return { kind: "failed", reason: reasonOf(outcome) }
  if (!(await checkGoogleApproval(outcome.value.approval, target)))
    return { kind: "failed", reason: reasonOf({ kind: "mismatch" }) }
  return {
    kind: "ready",
    prepared: outcome.value.approval,
    clientSecretStored: outcome.value.clientSecretStored,
  }
}

const GOOGLE_HOST = "https://accounts.google.com/"

/**
 * Signs the prepared sign-in and starts it, then hands Google's address to `navigate`. The
 * client secret, when the vault has none, is read from its field only at send time.
 */
export async function startGoogle(
  signed: Signer,
  target: GoogleTarget,
  prepared: GateControlPrepared,
  read: (() => string) | undefined,
  navigate: (url: string) => void
): Promise<SecretResult> {
  const payload = googlePayload(prepared.payload)
  if (payload === undefined)
    return { kind: "failed", reason: reasonOf({ kind: "mismatch" }) }
  const sent = await signed(
    {
      action: `Sign in to ${googleName(target)} with Google`,
      fields: [
        ["Connection", googleName(target)],
        ["Lets eido", GOOGLE_TARGETS[target].lets],
      ],
      details: [
        ["Google client", payload.client],
        ["Google client ID", payload.clientId],
      ],
      payloadHash: prepared.payloadHash,
    },
    () =>
      submitControl(
        prepared,
        "/admin/connectors/google/start",
        validateGateGoogleConnectStarted,
        () => ({
          target,
          ...(read === undefined ? {} : { clientSecret: read() }),
        })
      )
  )
  if (sent.kind !== "ok") return settle(sent)
  if (!sent.value.authorizationUrl.startsWith(GOOGLE_HOST))
    return {
      kind: "failed",
      reason: "the address to open is not Google's",
    }
  navigate(sent.value.authorizationUrl)
  return {
    kind: "sealed",
    message: "Opening Google…",
  }
}

export function googleName(target: GoogleTarget): string {
  return target === "gmail-read" ? "Gmail (read only)" : displayName(target)
}

/** What removing a connector's secrets says to the owner before the tap, per connector. */
export function removeCopy(id: string): {
  button: string
  fields: readonly (readonly [string, string])[]
} {
  const name = displayName(id)
  return {
    button: `Remove ${name}`,
    fields: [
      [
        "Deleted",
        id === PROTON
          ? "The Bridge password in the vault"
          : `${name}'s tokens in the vault`,
      ],
      [
        "Kept",
        id === "drive" ? "Files already indexed" : "Mail already indexed",
      ],
    ],
  }
}

/** Deletes the connector's secrets. It only takes access away, so it runs through `useAdmin().tapped`. */
export function removeConnector(
  id: string
): Promise<GateOutcome<GateConnectorRemoved>> {
  return callGate(
    `/admin/connectors/${encodeURIComponent(id)}/remove`,
    validateGateConnectorRemoved,
    { method: "POST", body: {} }
  )
}

/** Why a remove failed, in words for the page's alert. */
export function removeFailure(
  outcome: Exclude<GateOutcome<unknown>, { kind: "ok" }>
): string {
  return reasonOf(outcome)
}

/** What the gate's callback left in the page address after a Google sign-in. */
export type GoogleLanding =
  | { kind: "expired" }
  | { kind: "connected"; target: GoogleTarget; health: string }
  | { kind: "failed"; target: GoogleTarget; reason: string }

const isTarget = (value: string): value is GoogleTarget =>
  Object.hasOwn(GOOGLE_TARGETS, value)

/** Reads what the gate's callback sent: google and connected, google and error, or error=expired. */
export function readGoogleLanding(params: ThingParams): GoogleLanding | null {
  const { google: target, connected, error } = params
  if (error === "expired" && target === undefined) return { kind: "expired" }
  if (target === undefined || !isTarget(target)) return null
  if (connected !== undefined)
    return { kind: "connected", target, health: connected }
  return error === undefined ? null : { kind: "failed", target, reason: error }
}

const FAILURE_REASONS: Readonly<Record<string, string>> = {
  denied: "Google sign-in was denied.",
  invalid_callback: "Google's answer was not valid.",
  token_endpoint_unreachable:
    "Google could not be reached to finish the sign-in.",
  token_endpoint_refused: "Google refused the sign-in.",
  no_refresh_token: "Google did not give a refresh token.",
  scope_not_granted: "The access eido asked for was not granted.",
  removed: "It was removed while the sign-in was open.",
}

/** The landing's one-line message. */
export function landingMessage(landing: GoogleLanding): string {
  if (landing.kind === "expired")
    return "The Google sign-in expired or was already used. Start it again."
  const name = googleName(landing.target)
  if (landing.kind === "failed")
    return `${name} was not connected. ${FAILURE_REASONS[landing.reason] ?? "The sign-in failed."}`
  if (landing.health === "unpinned")
    return `${name} signed in, but eido has no reviewed list of what it can do, so it stays off.`
  return landing.health === "healthy"
    ? `${name} connected.`
    : `${name} signed in, but its first check did not work.`
}
