import type { DatabaseSync } from "node:sqlite"
import {
  PASS_MANAGER_NAMES,
  validateGatePassCompletion,
  validateGatePassRequest,
} from "@eido/schemas"
import type {
  GatePassPrepared,
  GatePassSaved,
  GatePassSettings,
  GatePassView,
  PassManager,
} from "@eido/schemas"
import { storeWhile } from "../connect-start"
import { controlRefusal } from "../control-approvals"
import type { Seen } from "../health/seen"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OwnerTableInvalid, SettingStale } from "../owner-table"
import { invalid, jsonBody } from "../phone/shared"
import type { Vault } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"
import { managerOf, PassError, passTokenKey } from "./reader"
import type { PassFailure, PassReaders } from "./reader"
import { PASS_TARGET, passSettings } from "./settings"
import { checkPassKeys } from "./vendor-keys"

// The phone listener's side of the owner's password manager (ADR 0021). The settings are one signed
// policy.set ceremony. The access token travels once, in the completion body, into the gate vault.
// No route returns the token or a value read from a manager.

export type PassRouteState = {
  db: DatabaseSync
  vault?: Vault
  webAuthn?: WebAuthnConfig
  /** A reader for each manager; undefined without a vault. */
  pass?: PassReaders
  /** Whether each manager's pinned command can run; one that is absent is not set up. */
  passCommands?: PassCommandStates
  /** Keeps how the last read of each key went. */
  seen?: Pick<Seen, "pass">
}

export type PassCommandStates = Readonly<
  Partial<Record<PassManager, "ready" | "refused">>
>

const NAMES: Readonly<Record<PassManager, string>> = {
  proton_pass: "Proton Pass",
  onepassword: "1Password",
  bitwarden: "Bitwarden",
}

const MESSAGES: Readonly<Record<PassFailure, (name: string) => string>> = {
  no_token: (name) => `no ${name} access token is stored`,
  sign_in_failed: (name) =>
    `${name} refused the access token or could not be reached`,
  not_readable: (name) => `${name} could not be read`,
  cli_unavailable: (name) => `the ${name} command is not set up on the Mac`,
  timeout: (name) => `${name} did not answer in time`,
}

/** How each manager starts a token. A token of another's is refused before anything is signed. */
const TOKEN_START: Readonly<Record<PassManager, string>> = {
  proton_pass: "pst_",
  onepassword: "ops_",
  bitwarden: "0.",
}

/** `GET /pass`: what is set up and signed. A vault that cannot be read is 503, not "no token". */
export async function getPass(state: PassRouteState): Promise<Reply> {
  let settings: GatePassSettings = { token: "keep", keys: [] }
  let verified = true
  try {
    settings = passSettings.approved(state.db)
  } catch {
    verified = false
  }
  const command = (manager: PassManager) =>
    state.passCommands?.[manager] ?? "not_set_up"
  try {
    const body: GatePassView = {
      commands: {
        proton_pass: command("proton_pass"),
        onepassword: command("onepassword"),
        bitwarden: command("bitwarden"),
      },
      tokenSet:
        (await state.vault?.get(passTokenKey(managerOf(settings)))) !==
        undefined,
      verified,
      settings,
    }
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the stored token cannot be checked")
  }
}

/** Another manager starts with a token of its own: the last one's is deleted when it is signed. */
function switchesWithoutToken(
  state: PassRouteState,
  settings: GatePassSettings
): boolean {
  if (settings.token !== "keep") return false
  try {
    return managerOf(passSettings.approved(state.db)) !== managerOf(settings)
  } catch {
    // Settings that do not verify name no manager to switch from.
    return false
  }
}
const NEEDS_TOKEN = "another password manager needs its own access token"

/** `POST /pass/prepare`: parses the whole replacement and returns the ceremony the passkey signs. */
export async function preparePassRoute(
  request: GateRequest,
  state: PassRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGatePassRequest(parsed.value)
  if (!checked.ok)
    return invalid(
      "password manager settings and what they replace",
      checked.errors
    )
  try {
    const { settings, replaces } = checked.value
    const prepared = passSettings.prepare(state.db, settings, replaces)
    if (switchesWithoutToken(state, prepared.value))
      return apiError(400, "invalid_request", NEEDS_TOKEN)
    const body: GatePassPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: PASS_TARGET,
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      settings: prepared.value,
    }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    if (error instanceof SettingStale)
      return apiError(409, "stale", error.message)
    return apiError(503, "unavailable", "the change could not be prepared")
  }
}

/**
 * `POST /pass/complete`: stores the settings only inside a verified, single-use passkey assertion
 * over exactly these settings, then does to the token what they say. One manager is read at a time:
 * a token and a session left from another are deleted.
 */
export async function completePassRoute(
  request: GateRequest,
  state: PassRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const completion = validateGatePassCompletion(parsed.value)
  // The schema's own errors could quote the body, which can hold the token.
  if (!completion.ok)
    return apiError(
      400,
      "invalid_request",
      "the request must contain settings, authorization and, for a new token, a token in the form the password manager made it"
    )
  const { settings, token, authorization } = completion.value
  if ((settings.token === "set") !== (token !== undefined))
    return apiError(
      400,
      "invalid_request",
      "a token is sent exactly when the settings set one"
    )
  if (switchesWithoutToken(state, settings))
    return apiError(400, "invalid_request", NEEDS_TOKEN)
  const manager = managerOf(settings)
  if (token !== undefined && !token.startsWith(TOKEN_START[manager]))
    return apiError(
      400,
      "invalid_request",
      `that is not a ${NAMES[manager]} access token`
    )
  if (state.vault === undefined)
    return apiError(503, "unavailable", "the gate has no vault configured")
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    passSettings.set(state.db, settings, {
      config: state.webAuthn,
      request: authorization,
    })
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    return controlRefusal(
      error,
      apiError(409, "already_decided", "the change was refused")
    )
  }
  try {
    await settleTokens(
      state,
      settings,
      token === undefined
        ? undefined
        : { value: token, stands: () => keepsToken(state.db, manager) }
    )
  } catch {
    // The page reads `tokenSet` again, so the owner sees what the vault holds now.
    return apiError(503, "unavailable", "the vault did not take the change")
  }
  const body: GatePassSaved = { saved: true }
  return { status: 200, body }
}

/** Whether the settings in force still read this manager with a stored token. */
function keepsToken(db: DatabaseSync, manager: PassManager): boolean {
  try {
    const now = passSettings.approved(db)
    return managerOf(now) === manager && now.token !== "remove"
  } catch {
    return false
  }
}

/**
 * Does to the stored tokens what the settings now in force say: a new one is stored, a removed one
 * and any that another manager left are deleted, each with its session. Every step is tried, so one
 * that fails leaves no other behind; then it throws. The owner can remove the token while the steps
 * before it run, so a new one is stored only while it still `stands`.
 */
export async function settleTokens(
  { vault, pass, seen }: Pick<PassRouteState, "vault" | "pass" | "seen">,
  settings: GatePassSettings,
  token?: { value: string; stands: () => boolean }
): Promise<void> {
  // What a manager answered was about the settings and the token of before.
  seen?.pass.clear()
  let failures = 0
  const attempt = (step: () => Promise<unknown> | undefined) =>
    Promise.resolve()
      .then(step)
      .catch(() => (failures += 1))
  const manager = managerOf(settings)
  for (const other of PASS_MANAGER_NAMES) {
    const key = passTokenKey(other)
    const kept = other === manager && settings.token !== "remove"
    if (!kept) await attempt(() => vault?.delete(key))
    else if (vault !== undefined && token !== undefined)
      await attempt(() => storeWhile(vault, token.stands, [[key, token.value]]))
    // The next read signs in with the new token, and a removed one leaves no session behind.
    if (!kept || token !== undefined)
      await attempt(() => pass?.[other].forget())
  }
  if (failures > 0) throw new Error("the vault did not take the change")
}

const failed = (manager: PassManager, error: unknown) => {
  const code = error instanceof PassError ? error.code : "not_readable"
  return apiError(
    code === "timeout" ? 504 : 503,
    "unavailable",
    MESSAGES[code](NAMES[manager])
  )
}

/** `POST /pass/items`: the titles the token can see, for the owner to pick from. */
export async function passItemsRoute(state: PassRouteState): Promise<Reply> {
  let manager: PassManager
  try {
    manager = managerOf(passSettings.approved(state.db))
  } catch {
    return apiError(503, "unavailable", "the settings cannot be verified")
  }
  const reader = state.pass?.[manager]
  if (reader === undefined)
    return failed(manager, new PassError("cli_unavailable"))
  try {
    return { status: 200, body: await reader.items() }
  } catch (error) {
    return failed(manager, error)
  }
}

/** `POST /pass/check`: whether each signed key can be read now, a word each. */
export async function passCheckRoute(state: PassRouteState): Promise<Reply> {
  try {
    return { status: 200, body: await checkPassKeys(state) }
  } catch {
    return apiError(503, "unavailable", "the settings cannot be verified")
  }
}
