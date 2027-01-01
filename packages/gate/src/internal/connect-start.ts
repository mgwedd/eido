import type { DatabaseSync } from "node:sqlite"
import type { Vault, VaultKey } from "./vault/vault"

// A connect takes several steps: the owner signs it, a service answers, and only then does its
// credential go to the vault. A connector the owner removes in between stays removed, and so does
// one whose connect was started on a device they have removed since. A connect lives in this
// process's memory and ends with it, so the count of removals does too.

const removals = new WeakMap<DatabaseSync, Map<string, number>>()

const removalsOf = (db: DatabaseSync, connector: string): number =>
  removals.get(db)?.get(connector) ?? 0

/** Ends every connect of this connector that has started. Called before its credentials are deleted. */
export function endStartedConnects(db: DatabaseSync, connector: string): void {
  const counts = removals.get(db) ?? new Map<string, number>()
  removals.set(db, counts)
  counts.set(connector, removalsOf(db, connector) + 1)
}

export type ConnectStart = {
  connector: string
  removals: number
  /** The passkey that signed the start; undefined for one made on the Mac. */
  signedBy: string | undefined
}

export const startConnect = (
  db: DatabaseSync,
  connector: string,
  signedBy?: string
): ConnectStart => ({
  connector,
  removals: removalsOf(db, connector),
  signedBy,
})

/** Whether a connect may still store what it got: nothing it rests on was removed since it started. */
export function connectStands(db: DatabaseSync, start: ConnectStart): boolean {
  if (removalsOf(db, start.connector) !== start.removals) return false
  return (
    start.signedBy === undefined ||
    db
      .prepare(
        "SELECT 1 FROM credentials WHERE credential_id = ? AND revoked_at IS NULL"
      )
      .get(start.signedBy) !== undefined
  )
}

/**
 * Stores credentials only while `stands` holds, asked before each one and once more at the end: a
 * removal can come while the vault is writing. False when it no longer held, with none of them left.
 */
export async function storeWhile(
  vault: Vault,
  stands: () => boolean,
  entries: readonly (readonly [VaultKey, string])[]
): Promise<boolean> {
  const stored: VaultKey[] = []
  for (const [key, secret] of entries) {
    if (!stands()) break
    await vault.set(key, secret)
    stored.push(key)
  }
  if (stored.length === entries.length && stands()) return true
  for (const key of stored) await vault.delete(key)
  return false
}
