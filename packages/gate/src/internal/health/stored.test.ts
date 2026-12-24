import { describe, expect, it } from "vitest"
import { InMemoryVault } from "../vault/vault"
import type { Vault, VaultKey } from "../vault/vault"
import { createStored, STORED_TTL_MS } from "./stored"

const KEY: VaultKey = {
  connector: "gmail",
  kind: "refresh_token",
  client: "read",
}

function counted(vault: Vault) {
  let reads = 0
  return {
    reads: () => reads,
    vault: {
      get: (key: VaultKey) => {
        reads += 1
        return vault.get(key)
      },
      set: (key: VaultKey, secret: string) => vault.set(key, secret),
      delete: (key: VaultKey) => vault.delete(key),
    },
  }
}

describe("createStored", () => {
  it("looks once in half a minute, and never hands out the secret", async () => {
    const inner = new InMemoryVault()
    await inner.set(KEY, "a-secret")
    const { vault, reads } = counted(inner)
    let at = 0
    const stored = createStored(vault, () => at)
    expect(await stored.has(KEY)).toBe(true)
    at = STORED_TTL_MS - 1
    expect(await stored.has(KEY)).toBe(true)
    expect(reads()).toBe(1)
    at = STORED_TTL_MS
    await stored.has(KEY)
    expect(reads()).toBe(2)
  })

  it("looks again at once after a change through the watched vault", async () => {
    const inner = new InMemoryVault()
    const stored = createStored(inner, () => 0)
    const vault = stored.watch(inner)
    expect(await stored.has(KEY)).toBe(false)
    await vault.set(KEY, "a-secret")
    expect(await stored.has(KEY)).toBe(true)
    expect(await vault.get(KEY)).toBe("a-secret")
    await vault.delete(KEY)
    expect(await stored.has(KEY)).toBe(false)
  })

  it("says neither yes nor no while the vault cannot be read, or is not there", async () => {
    const locked: Vault = {
      get: () => Promise.reject(new Error("locked")),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    }
    expect(await createStored(locked, () => 0).has(KEY)).toBeUndefined()
    expect(await createStored(undefined, () => 0).has(KEY)).toBeUndefined()
  })
})
