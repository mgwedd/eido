import type { DatabaseSync } from "node:sqlite"
import { validateGatePassCompletion } from "@eido/schemas"
import type {
  GatePassPrepared,
  GatePassSaved,
  GatePassSettings,
  GatePassView,
} from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OwnerTableInvalid } from "../owner-table"
import { jsonBody } from "../phone/shared"
import type { Vault } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"
import { PASS_TOKEN_KEY, PassError } from "./pass-cli"
import type { PassCli, PassFailure } from "./pass-cli"
import { PASS_TARGET, passSettings } from "./settings"
import { checkPassKeys } from "./vendor-keys"

// The phone listener's side of Proton Pass (ADR 0021). The settings are one signed policy.set
// ceremony. The access token travels once, in the completion body, into the gate vault. No route
// returns the token or a value read from Pass.

export type PassRouteState = {
  db: DatabaseSync
  vault?: Vault
  webAuthn?: WebAuthnConfig
  /** The pinned CLI; undefined when none is configured or its pin did not match at start. */
  pass?: PassCli
  /** Whether a CLI is configured at all, to tell "not set up" from "refused". */
  passConfigured?: boolean
}

const MESSAGES: Readonly<Record<PassFailure, string>> = {
  no_token: "no Proton Pass access token is stored",
  sign_in_failed: "Proton Pass refused the access token",
  not_readable: "Proton Pass could not be read",
  cli_unavailable: "the Proton Pass command is not set up on the Mac",
  timeout: "Proton Pass did not answer in time",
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
  try {
    const body: GatePassView = {
      cli:
        state.pass !== undefined
          ? "ready"
          : state.passConfigured === true
            ? "refused"
            : "not_set_up",
      tokenSet: (await state.vault?.get(PASS_TOKEN_KEY)) !== undefined,
      verified,
      settings,
    }
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the stored token cannot be checked")
  }
}

/** `POST /pass/prepare`: parses the whole replacement and returns the ceremony the passkey signs. */
export async function preparePassRoute(
  request: GateRequest,
  state: PassRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    const prepared = passSettings.prepare(state.db, parsed.value)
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
    return apiError(503, "unavailable", "the change could not be prepared")
  }
}

/**
 * `POST /pass/complete`: stores the settings only inside a verified, single-use passkey assertion
 * over exactly these settings, then does to the token what they say.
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
      "the request must contain settings, authorization and, for a new token, a token that starts with pst_"
    )
  const { settings, token, authorization } = completion.value
  if ((settings.token === "set") !== (token !== undefined))
    return apiError(
      400,
      "invalid_request",
      "a token is sent exactly when the settings set one"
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
    return apiError(409, "already_decided", "the change was refused")
  }
  try {
    if (token !== undefined) await state.vault.set(PASS_TOKEN_KEY, token)
    await settleToken(state, settings)
  } catch {
    // The page reads `tokenSet` again, so the owner sees what the vault holds now.
    return apiError(503, "unavailable", "the vault did not take the change")
  }
  const body: GatePassSaved = { saved: true }
  return { status: 200, body }
}

/** Does to the stored token what the settings now in force say. */
export async function settleToken(
  state: Pick<PassRouteState, "vault" | "pass">,
  settings: GatePassSettings
): Promise<void> {
  if (settings.token === "remove") await state.vault?.delete(PASS_TOKEN_KEY)
  // The next read signs in with the new token, and a removed one leaves no session behind.
  if (settings.token !== "keep") await state.pass?.forget()
}

const failed = (error: unknown) => {
  const code = error instanceof PassError ? error.code : "not_readable"
  return apiError(code === "timeout" ? 504 : 503, "unavailable", MESSAGES[code])
}

/** `POST /pass/items`: the titles the token can see, for the owner to pick from. */
export async function passItemsRoute(state: PassRouteState): Promise<Reply> {
  if (state.pass === undefined) return failed(new PassError("cli_unavailable"))
  try {
    return { status: 200, body: await state.pass.items() }
  } catch (error) {
    return failed(error)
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
