import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs"

// ADR 0007: the gate's data folder is 0700 and its database files 0600, checked at every start.
// `mkdir` with a mode and `new DatabaseSync` only set a mode on what they create, so a folder or a
// file from before, or one restored from a copy, would keep whatever it had. Core does the same for
// its own data (packages/core/src/data-perms.ts); the two planes share no code (ADR 0003).

const SIDECARS = ["", "-wal", "-shm", "-journal"] as const

/** Creates the folder if needed and lets only its owner in. */
export function secureDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/**
 * Makes a database file and SQLite's files beside it readable to their owner only. One that is
 * missing is created that way first, so it never exists open to anyone else. Call it before the
 * database opens, and after, for the files that opening creates.
 */
export function secureDatabase(path: string): void {
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600))
  for (const suffix of SIDECARS) {
    const file = `${path}${suffix}`
    if (existsSync(file)) chmodSync(file, 0o600)
  }
}
