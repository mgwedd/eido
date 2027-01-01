import type { Vault, VaultKey } from "../vault/vault"
import { vaultKeyId } from "../vault/vault"

// Whether the vault holds a secret, for the doctor. On the Mac each look starts a process, and a
// page asks for several at once, so an answer is good for half a minute. Never a value.

export const STORED_TTL_MS = 30_000

export type Stored = {
  /** Undefined when the vault cannot say, such as a locked keychain. */
  has: (key: VaultKey) => Promise<boolean | undefined>
  /** The same vault; a change through it drops every remembered answer. */
  watch: (vault: Vault) => Vault
}

export function createStored(
  vault: Vault | undefined,
  now: () => number
): Stored {
  const known = new Map<
    string,
    { at: number; held: Promise<boolean | undefined> }
  >()
  return {
    has: (key) => {
      if (vault === undefined) return Promise.resolve(undefined)
      const id = vaultKeyId(key)
      const last = known.get(id)
      if (last !== undefined && now() - last.at < STORED_TTL_MS)
        return last.held
      const held = vault.get(key).then(
        (value) => value !== undefined,
        () => undefined
      )
      known.set(id, { at: now(), held })
      return held
    },
    watch: (watched) => ({
      get: (key) => watched.get(key),
      set: async (key, secret) => {
        await watched.set(key, secret)
        known.clear()
      },
      delete: async (key) => {
        await watched.delete(key)
        known.clear()
      },
    }),
  }
}
