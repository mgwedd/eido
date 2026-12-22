import { BRIDGE_PASSWORD_KEY } from "./bridge/bridge"
import { PROTON_CALENDAR_CONNECTOR, PROTON_CONNECTOR } from "./bridge/config"
import { SIMPLEFIN_CONNECTOR, SIMPLEFIN_KEY } from "./connector-secrets"
import { vaultKey } from "./google-connect"
import type { GoogleTarget } from "./google-connect"
import type { Vault, VaultKey } from "./vault/vault"

/** Which connectors the vault holds a credential for (#1393): presence only, never a value. */
export type StoredCredentials = {
  /** By connector name; no entry when the connector takes none or the vault cannot be read. */
  connectors: ReadonlyMap<string, boolean>
  google: (target: GoogleTarget) => { credentialStored?: boolean }
}

/** Whether the vault holds `key`; undefined when it cannot say, such as a locked keychain. */
async function holds(
  vault: Vault | undefined,
  key: VaultKey
): Promise<boolean | undefined> {
  try {
    return vault === undefined
      ? undefined
      : (await vault.get(key)) !== undefined
  } catch {
    return undefined
  }
}

export async function storedCredentials(
  vault: Vault | undefined
): Promise<StoredCredentials> {
  const [gmail, gmailRead, drive, bridge, simplefin] = await Promise.all([
    holds(vault, vaultKey("gmail", "refresh_token")),
    holds(vault, vaultKey("gmail-read", "refresh_token")),
    holds(vault, vaultKey("drive", "refresh_token")),
    holds(vault, BRIDGE_PASSWORD_KEY),
    holds(vault, SIMPLEFIN_KEY),
  ])
  const google = { gmail, "gmail-read": gmailRead, drive }
  const connectors = new Map<string, boolean>()
  for (const [name, stored] of [
    // Either Gmail client's grant is a connection that a new sign-in would replace.
    ["gmail", gmail === true || gmailRead === true ? true : gmail],
    ["drive", drive],
    [PROTON_CONNECTOR, bridge],
    [PROTON_CALENDAR_CONNECTOR, bridge],
    [SIMPLEFIN_CONNECTOR, simplefin],
  ] as const)
    if (stored !== undefined) connectors.set(name, stored)
  return {
    connectors,
    google: (target) => {
      const credentialStored = google[target]
      return credentialStored === undefined ? {} : { credentialStored }
    },
  }
}
