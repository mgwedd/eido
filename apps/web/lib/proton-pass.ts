import {
  INFERENCE_VENDOR_HOSTS,
  validateGatePassCheck,
  validateGatePassItems,
  validateGatePassPrepared,
  validateGatePassView,
  validateInferenceVendor,
  type GatePassCheck,
  type GatePassItems,
  type GatePassSettings,
  type GatePassView,
  type InferenceVendor,
  type PassKeyReference,
} from "@eido/schemas"
import { VENDOR_LABELS } from "@/lib/admin/inference"
import type { ToolLimitOutcome } from "@/lib/ask-settings"
import {
  callElevated,
  loadView,
  signSettings,
  type ElevatedResult,
  type ViewLoad,
} from "@/lib/owner-settings"

// Settings, Proton Pass (ADR 0021): the access token the gate signs in with, and which item holds
// each model vendor's API key. The owner picks items by title; what is signed is their ids. The
// token is read from its field at send time, and no key is ever shown here.

const PASS_PATH = "/pass"

export type PassItem = GatePassItems["items"][number]
export type PassCheckResult = GatePassCheck["results"][number]

/** Which item each vendor's key is read from; a vendor that is not listed is not read from Pass. */
export type PassDraft = Readonly<
  Partial<Record<InferenceVendor, Omit<PassKeyReference, "vendor">>>
>

/** Every vendor the gate can call, in the order its host list has them. */
export const PASS_VENDORS: readonly InferenceVendor[] = Object.keys(
  INFERENCE_VENDOR_HOSTS
).flatMap((name) => {
  const vendor = validateInferenceVendor(name)
  return vendor.ok ? [vendor.value] : []
})

/** The field `pass-cli` finds a login's password under. */
export const DEFAULT_FIELD = "password"

export const loadPass = (
  signal?: AbortSignal
): Promise<ViewLoad<GatePassView>> =>
  loadView(PASS_PATH, validateGatePassView, signal)

export const listPassItems = (): Promise<ElevatedResult<GatePassItems>> =>
  callElevated(`${PASS_PATH}/items`, validateGatePassItems)

export const checkPass = (): Promise<ElevatedResult<GatePassCheck>> =>
  callElevated(`${PASS_PATH}/check`, validateGatePassCheck)

export const signPass = (
  settings: GatePassSettings,
  readToken?: () => string
): Promise<ToolLimitOutcome> =>
  signSettings({
    path: PASS_PATH,
    target: "proton-pass",
    settings,
    validatePrepared: validateGatePassPrepared,
    ...(readToken === undefined
      ? {}
      : { secrets: () => ({ token: cleanToken(readToken()) }) }),
  })

/** The token itself, from what Proton's page copies: the value alone or `NAME=value`. */
export function cleanToken(text: string): string {
  return text
    .trim()
    .replace(/^(export\s+)?PROTON_PASS_PERSONAL_ACCESS_TOKEN=/, "")
    .replace(/^(["'])(.*)\1$/, "$2")
}

/** Whether `text` is an access token as Proton makes them; anything else is not sent. */
export const isToken = (text: string): boolean =>
  text.length <= 1024 && /^pst_[!-~]+::[!-~]+$/.test(text)

export function draftFromSettings(settings: GatePassSettings): PassDraft {
  return Object.fromEntries(
    settings.keys.map(({ vendor, ...reference }) => [vendor, reference])
  )
}

export const keysFromDraft = (draft: PassDraft): PassKeyReference[] =>
  PASS_VENDORS.flatMap((vendor) => {
    const reference = draft[vendor]
    return reference === undefined ? [] : [{ vendor, ...reference }]
  })

/** Whether the picks differ from what is signed. */
export const draftChanged = (
  settings: GatePassSettings,
  draft: PassDraft
): boolean =>
  JSON.stringify(keysFromDraft(draft)) !==
  JSON.stringify(keysFromDraft(draftFromSettings(settings)))

/** The settings that change only the picks: the token and its date stay as they are. */
export const keepToken = (
  settings: GatePassSettings,
  draft: PassDraft
): GatePassSettings => ({
  token: "keep",
  ...(settings.tokenExpiresOn === undefined
    ? {}
    : { tokenExpiresOn: settings.tokenExpiresOn }),
  keys: keysFromDraft(draft),
})

const DAY_MS = 86_400_000
/** How long before the expiry the page starts to say so. */
const WARN_DAYS = 14

/** The line about the token's expiry, and whether it needs the owner. */
export function expiryNote(
  expiresOn: string | undefined,
  now: number
): { urgent: boolean; text: string } {
  if (expiresOn === undefined)
    return { urgent: false, text: "No expiry date noted." }
  const today = Date.parse(new Date(now).toISOString().slice(0, 10))
  const days = Math.round((Date.parse(expiresOn) - today) / DAY_MS)
  if (days < 0)
    return {
      urgent: true,
      text: `Expired on ${expiresOn}. Make a new token in Proton Pass and paste it here.`,
    }
  if (days <= WARN_DAYS)
    return {
      urgent: true,
      text: `Expires on ${expiresOn}. Renew it in Proton Pass and paste the new token here.`,
    }
  return { urgent: false, text: `Expires on ${expiresOn}.` }
}

const CHECK_TEXT: Readonly<Record<PassCheckResult["status"], string>> = {
  ok: "key read",
  no_token: "no access token is stored",
  sign_in_failed: "Proton Pass refused the access token",
  not_readable: "the item or field could not be read",
  not_a_key:
    "the field does not hold an API key (8 to 512 characters, no spaces)",
  cli_unavailable: "pass-cli cannot run on the Mac",
  timeout: "Proton Pass did not answer in time",
}

export const checkLine = ({ vendor, status }: PassCheckResult): string =>
  `${VENDOR_LABELS[vendor]}: ${CHECK_TEXT[status]}`

export const CLI_MESSAGES: Readonly<Record<GatePassView["cli"], string>> = {
  ready: "",
  not_set_up:
    "pass-cli is not set up on the Mac, so eido cannot read Proton Pass. Set EIDO_PASS_CLI_PATH and EIDO_PASS_CLI_SHA256 there; docs/proton-pass.md has the steps.",
  refused:
    "The gate refused pass-cli: the file changed, or someone else could change it. Check its place and renew EIDO_PASS_CLI_SHA256 on the Mac, then restart eido.",
}
