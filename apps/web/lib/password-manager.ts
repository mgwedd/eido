import {
  INFERENCE_VENDOR_HOSTS,
  PASS_MANAGER_NAMES,
  PASS_MANAGERS,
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
  type PassManager,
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

// Settings, Password manager (ADR 0021): which manager the gate reads, the access token it signs in
// with, and which item holds each model vendor's API key. The owner picks items by title; what is signed is their ids. The
// token is read from its field at send time, and no key is ever shown here.

const PASS_PATH = "/pass"

export type PassItem = GatePassItems["items"][number]
export type PassCheckResult = GatePassCheck["results"][number]

/** Which item each vendor's key is read from; a vendor that is not listed is not read from it. */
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

export type ManagerWords = {
  name: string
  /** What its access token starts with, as the owner sees it. */
  tokenStart: string
  token: RegExp
  /** Where the owner makes the token, and what to grant it. */
  tokenHelp: string
  /** Proton Pass always asks for an expiry; the others can make a token without one. */
  expiryNeeded: boolean
  /** Whether an item has more than one field to choose from. */
  fields: boolean
  /** What the picker finds nothing in. */
  empty: string
}

export const MANAGERS: Readonly<Record<PassManager, ManagerWords>> = {
  onepassword: {
    name: "1Password",
    tokenStart: "ops_",
    token: /^ops_[A-Za-z0-9_=-]+$/,
    tokenHelp:
      "Make a service account on 1Password.com that can only read one vault, which holds only your model API keys. It cannot be given your Personal or Private vault.",
    expiryNeeded: false,
    fields: true,
    empty:
      "The token sees no items. A service account's vaults cannot be changed: make a new one with the vault that holds your keys.",
  },
  bitwarden: {
    name: "Bitwarden",
    tokenStart: "0.",
    token: /^0\.[0-9a-f-]{36}\.[!-~]+:[!-~]+$/,
    tokenHelp:
      "Make a machine account in Bitwarden Secrets Manager that can only read one project, which holds only your model API keys. Your password vault stays closed to eido.",
    expiryNeeded: false,
    fields: false,
    empty:
      "The token sees no secrets. Give the machine account read access to a project in Bitwarden.",
  },
  proton_pass: {
    name: "Proton Pass",
    tokenStart: "pst_",
    token: /^pst_[!-~]+::[!-~]+$/,
    tokenHelp:
      "Make one in Proton Pass for an agent, as a viewer of one vault that holds only your model API keys.",
    expiryNeeded: true,
    fields: true,
    empty: "The token sees no items. Grant it a whole vault in Proton Pass.",
  },
}

/** The manager the settings name. Settings signed before there was a choice mean Proton Pass. */
export const managerOf = (settings: GatePassSettings): PassManager =>
  settings.manager ?? "proton_pass"

/**
 * The manager to show first: the one that is signed, or the only one set up on the Mac. With
 * neither, none: eido has no favorite.
 */
export function firstManager(view: GatePassView): PassManager | null {
  if (view.tokenSet || view.settings.manager !== undefined)
    return managerOf(view.settings)
  const ready = PASS_MANAGER_NAMES.filter(
    (manager) => view.commands[manager] === "ready"
  )
  return ready.length === 1 ? (ready[0] ?? null) : null
}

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
  replaces: string,
  readToken?: () => string
): Promise<ToolLimitOutcome> =>
  signSettings({
    path: PASS_PATH,
    target: "proton-pass",
    settings,
    replaces,
    validatePrepared: validateGatePassPrepared,
    ...(readToken === undefined
      ? {}
      : { secrets: () => ({ token: cleanToken(readToken()) }) }),
  })

/** The token itself, from what a manager's page copies: the value alone or `NAME=value`. */
export function cleanToken(text: string): string {
  return text
    .trim()
    .replace(/^(export\s+)?[A-Z][A-Z_]*=/, "")
    .replace(/^(["'])(.*)\1$/, "$2")
}

/** Whether `text` is an access token as `manager` makes them; anything else is not sent. */
export const isToken = (manager: PassManager, text: string): boolean =>
  text.length <= 4096 && MANAGERS[manager].token.test(text)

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
  manager: managerOf(settings),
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
  manager: PassManager,
  expiresOn: string | undefined,
  now: number
): { urgent: boolean; text: string } {
  const { name } = MANAGERS[manager]
  if (expiresOn === undefined)
    return { urgent: false, text: "No expiry date noted." }
  const today = Date.parse(new Date(now).toISOString().slice(0, 10))
  const days = Math.round((Date.parse(expiresOn) - today) / DAY_MS)
  if (days < 0)
    return {
      urgent: true,
      text: `Expired on ${expiresOn}. Make a new token in ${name} and paste it here.`,
    }
  if (days <= WARN_DAYS)
    return {
      urgent: true,
      text: `Expires on ${expiresOn}. Renew it in ${name} and paste the new token here.`,
    }
  return { urgent: false, text: `Expires on ${expiresOn}.` }
}

const checkText = (
  manager: PassManager,
  status: PassCheckResult["status"]
): string => {
  const { name } = MANAGERS[manager]
  switch (status) {
    case "ok":
      return "key read"
    case "no_token":
      return "no access token is stored"
    case "sign_in_failed":
      return `${name} refused the access token or could not be reached`
    case "not_readable":
      return "the item or field could not be read"
    case "not_a_key":
      return "the field does not hold an API key (8 to 512 characters, no spaces)"
    case "cli_unavailable":
      return `${PASS_MANAGERS[manager].command} cannot run on the Mac`
    case "timeout":
      return `${name} did not answer in time`
  }
}

export const checkLine = (
  manager: PassManager,
  { vendor, status }: PassCheckResult
): string => `${VENDOR_LABELS[vendor]}: ${checkText(manager, status)}`

/** Why the Mac cannot run the manager's command, and what to do; undefined when it can. */
export function commandProblem(
  manager: PassManager,
  state: GatePassView["commands"][PassManager]
): string | undefined {
  const { command, pathEnv, sha256Env } = PASS_MANAGERS[manager]
  if (state === "not_set_up")
    return `${command} is not set up on the Mac, so eido cannot read ${MANAGERS[manager].name}. Set ${pathEnv} and ${sha256Env} there; docs/password-managers.md has the steps.`
  if (state === "refused")
    return `eido did not run ${command}: the file changed, or someone else could change it. Check its place and renew ${sha256Env} on the Mac, then restart eido.`
  return undefined
}
