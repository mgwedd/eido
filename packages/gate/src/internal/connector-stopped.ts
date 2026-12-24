import type { DatabaseSync } from "node:sqlite"

// Tells the owner once that a connector stopped for good: its credential or permission was
// refused, so it stays off until they act. The places that disable a connector for that reason
// report the change here; `main.ts` listens and sends the push. A failure that heals by itself
// (a breaker opening, a rate limit, a signed-out session) never disables, so it never gets here.

const listeners = new WeakMap<DatabaseSync, () => void>()
const checkedByOwner = new WeakMap<DatabaseSync, Set<string>>()

/** Sets the one listener for this database; it is told that a connector stopped, not which. */
export function onConnectorStopped(
  db: DatabaseSync,
  listener: () => void
): void {
  listeners.set(db, listener)
}

/** Call only when a connector went from enabled to disabled because its access was refused. */
export function reportConnectorStopped(db: DatabaseSync, name: string): void {
  if (checkedByOwner.get(db)?.has(name) === true) return
  listeners.get(db)?.()
}

/**
 * Runs the check that follows the owner's own connect or new secret. Its page answers them with
 * the refusal, so the same refusal is not also pushed.
 */
export async function withoutStoppedAlert<T>(
  db: DatabaseSync,
  name: string,
  check: () => Promise<T>
): Promise<T> {
  const names = checkedByOwner.get(db) ?? new Set<string>()
  checkedByOwner.set(db, names)
  names.add(name)
  try {
    return await check()
  } finally {
    names.delete(name)
  }
}
