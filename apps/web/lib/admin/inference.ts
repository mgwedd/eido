import {
  ACCESS_PARTIES,
  INFERENCE_VENDOR_HOSTS,
  validateGateInferenceCapabilities,
  validateGateInferenceKeySaved,
  validateGateInferenceModels,
  validateGateInferenceModelSet,
  type InferenceVendor,
} from "@eido/schemas"
import {
  prepareControl,
  submitControl,
  type SubmitOutcome,
} from "@/lib/admin/control"
import type { Signer, Tapper } from "@/lib/admin/connectors"
import { anyJson, callGate, type GateOutcome } from "@/lib/admin/gate"

// The providers of AI models outside eido, as the gate holds them (ADR 0012): the owner's key for
// each, and which of its models eido asks. What a model may read is in the access rules (ADR 0023),
// and lib/admin/outside-models.ts puts the two together.

const partyName = (vendor: InferenceVendor): string =>
  ACCESS_PARTIES.find(({ id }) => id === vendor)?.name ?? vendor

/**
 * How each provider is named: as the access rules name it. Keyed by the schema's union, so one more
 * does not compile until it is here.
 */
export const VENDOR_LABELS: Readonly<Record<InferenceVendor, string>> = {
  anthropic: partyName("anthropic"),
  openai: partyName("openai"),
  gemini: partyName("gemini"),
  lumo: partyName("lumo"),
}

export const vendorHost = (vendor: InferenceVendor): string =>
  INFERENCE_VENDOR_HOSTS[vendor]

export const KEY_PATTERN = /^[!-~]{8,512}$/

export const loadCapabilities = (signal?: AbortSignal) =>
  callGate("/inference/capabilities", validateGateInferenceCapabilities, {
    signal,
  })

/** A provider's list of models, or why there is none to pick from, as a line for the owner. */
export type ModelNames =
  | { kind: "ok"; models: readonly string[] }
  | { kind: "expired" }
  | { kind: "failed"; problem: string }

/** The models a provider lists for the owner's key. The gate sends it the key and nothing else. */
export async function loadModelNames(
  vendor: InferenceVendor,
  signal: AbortSignal
): Promise<ModelNames> {
  const outcome = await callGate(
    "/inference/models",
    validateGateInferenceModels,
    { method: "POST", body: { vendor }, signal }
  )
  if (outcome.kind === "expired") return { kind: "expired" }
  if (outcome.kind !== "ok")
    return {
      kind: "failed",
      problem: refusedKey(outcome)
        ? keyRefusedWords(vendor)
        : notDone("Could not read the list of models", reasonOf(outcome)),
    }
  const { models } = outcome.value
  return models.length === 0
    ? {
        kind: "failed",
        problem: `${VENDOR_LABELS[vendor]} lists no model that eido can ask.`,
      }
    : { kind: "ok", models }
}

/** Puts away the notice about the routes that ended. It changes nothing else. */
export async function dismissEnded(): Promise<SaveResult> {
  const outcome = await callGate("/inference/ended/dismiss", anyJson, {
    method: "POST",
  })
  if (outcome.kind === "ok") return { kind: "saved" }
  return outcome.kind === "expired"
    ? { kind: "expired" }
    : { kind: "refused", reason: reasonOf(outcome) }
}

/**
 * Saves which of a provider's models eido asks. The same provider reads the same items either way,
 * so it needs the session and no passkey.
 */
export async function setModel(
  vendor: InferenceVendor,
  model: string
): Promise<SaveResult> {
  const outcome = await callGate(
    "/inference/model",
    validateGateInferenceModelSet,
    { method: "POST", body: { vendor, model } }
  )
  if (outcome.kind === "ok") return { kind: "saved" }
  return outcome.kind === "expired"
    ? { kind: "expired" }
    : { kind: "refused", reason: reasonOf(outcome, vendor) }
}

/** What a change of a key or a model came to. */
export type SaveResult =
  | { kind: "saved" }
  | { kind: "cancelled" }
  | { kind: "expired" }
  | { kind: "refused"; reason: string }

type Failed = Exclude<
  GateOutcome<unknown> | SubmitOutcome<unknown> | { kind: "mismatch" },
  { kind: "ok" } | { kind: "cancelled" }
>

/** The provider itself turned the key down, so asking again with it comes to the same. */
const refusedKey = (outcome: Failed): boolean =>
  outcome.kind === "refused" && outcome.reason === "key_refused"

const keyRefusedWords = (vendor: InferenceVendor): string =>
  `${VENDOR_LABELS[vendor]} refused this key. Add it again.`

/** "Model not saved: the vault is locked.", with one full stop however the reason ends. */
export const notDone = (what: string, reason: string): string =>
  `${what}: ${reason.replace(/\.$/, "")}.`

/** The gate's own words for a refusal, or ours when it gave none or the provider refused the key. */
function reasonOf(outcome: Failed, vendor?: InferenceVendor): string {
  if (vendor !== undefined && refusedKey(outcome))
    return keyRefusedWords(vendor)
  switch (outcome.kind) {
    case "unreachable":
      return "no answer from your Mac"
    case "expired":
      return "the sign-in ended"
    case "step-up":
      return "it needs your passkey again"
    case "invalid":
      return "eido's answer could not be read"
    case "mismatch":
      return "eido prepared another key change, so nothing was signed"
    case "refused":
      if (outcome.code === "verification_failed")
        return "your passkey was not accepted"
      return outcome.message === undefined
        ? `eido refused it (${outcome.code})`
        : outcome.message
  }
}

/** What the key ceremony signs; the gate builds the same payload and the device compares. */
function keyPayload(vendor: InferenceVendor) {
  return {
    action: "inference.key.set",
    vendor,
    ...(vendor === "gemini"
      ? { notice: "use a billing-enabled (paid tier) key" }
      : {}),
  }
}

/** The text of a key, as the field holds it: nothing here keeps it. */
export type KeyReader = () => string

/** Seals a vendor's key in the gate's vault, signed with the passkey. */
export async function setKey(
  signed: Signer,
  vendor: InferenceVendor,
  readKey: KeyReader
): Promise<SaveResult> {
  if (!KEY_PATTERN.test(readKey().trim()))
    return {
      kind: "refused",
      reason: "a key is 8–512 printable characters with no spaces",
    }
  const prepared = await prepareControl({
    preparePath: "/inference/keys/prepare",
    prepareBody: { vendor, action: "set" },
    target: `inference_key:${vendor}`,
    payload: keyPayload(vendor),
  })
  if (prepared.kind === "expired") return { kind: "expired" }
  if (prepared.kind !== "ok")
    return { kind: "refused", reason: reasonOf(prepared, vendor) }
  const outcome = await signed(
    {
      action: `Set the ${VENDOR_LABELS[vendor]} key`,
      fields: [
        ["Vendor", VENDOR_LABELS[vendor]],
        ["Host", vendorHost(vendor)],
        ...(vendor === "gemini"
          ? [["Notice", "Use a billing-enabled (paid tier) key"] as const]
          : []),
      ],
      payloadHash: prepared.value.payloadHash,
    },
    () =>
      submitControl(
        prepared.value,
        "/inference/keys/set",
        validateGateInferenceKeySaved,
        () => ({ vendor, key: readKey().trim() }),
        "authorization"
      )
  )
  return keyResult(outcome, vendor)
}

/**
 * Deletes a vendor's key from the gate's vault. It only takes something away, so it needs the
 * session and no passkey (ADR 0023).
 */
export async function removeKey(
  tapped: Tapper,
  vendor: InferenceVendor
): Promise<SaveResult> {
  return keyResult(
    await tapped(
      {
        action: `Remove the ${VENDOR_LABELS[vendor]} key`,
        fields: [
          ["Vendor", VENDOR_LABELS[vendor]],
          ["Effect", "Deletes it from your Mac"],
        ],
      },
      () =>
        callGate("/inference/keys/remove", validateGateInferenceKeySaved, {
          method: "POST",
          body: { vendor },
        })
    ),
    vendor
  )
}

function keyResult(
  outcome: SubmitOutcome<unknown>,
  vendor: InferenceVendor
): SaveResult {
  if (outcome.kind === "ok") return { kind: "saved" }
  if (outcome.kind === "cancelled") return { kind: "cancelled" }
  return { kind: "refused", reason: reasonOf(outcome, vendor) }
}
