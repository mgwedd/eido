/**
 * Persistent relay state: registered OAuth clients and refresh-token families.
 *
 * One JSON file, mode 0600, in a 0700 directory, rewritten atomically
 * (write to a temp file, fsync, rename, fsync the directory). A save that
 * fails leaves the file as it was; a file that cannot be read is set aside,
 * never overwritten (D-024). Access tokens and authorization codes
 * are NOT persisted: they are short-lived and kept in memory only, so a relay
 * restart costs one refresh, never a re-consent.
 *
 * Refresh tokens are stored as SHA-256 digests, and so is a confidential
 * client's client_secret (marked "sha256:"; oauth.ts checks it), so the file
 * holds no token or secret a reader could present.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/sdk/shared/auth.js"
import { z } from "zod"

import { assertOwnerOnly } from "./config.js"

const refreshRecord = z.object({
  clientId: z.string(),
  familyId: z.string(),
  scopes: z.array(z.string()),
  resource: z.string(),
  /** Seconds since epoch. */
  expiresAt: z.number(),
})
export type RefreshRecord = z.infer<typeof refreshRecord>

const usedRefreshRecord = z.object({
  familyId: z.string(),
  expiresAt: z.number(),
  /** Seconds since epoch; set only on a token rotated by a refresh, which gets a short grace window. */
  rotatedAt: z.number().optional(),
  /** Hashes of the refresh tokens issued in its place (more than one after a retry). */
  successors: z.array(z.string()).optional(),
  /**
   * Seconds since epoch until which this token may still be redeemed after the
   * grace window. Removed once an access token issued in its place is used.
   * Without it (as in files from before it existed) only the grace window holds.
   */
  unansweredUntil: z.number().optional(),
})
export type UsedRefreshRecord = z.infer<typeof usedRefreshRecord>

const STATE_VERSION = 1
const relayState = z.object({
  version: z.literal(STATE_VERSION),
  clients: z.record(z.string(), OAuthClientInformationFullSchema),
  /** Keyed by hex SHA-256 of the refresh token. */
  refreshTokens: z.record(z.string(), refreshRecord),
  /**
   * Rotated-away refresh tokens, kept until expiry so reuse can be detected.
   * Required: a file without them would let a reused token pass unnoticed.
   */
  usedRefreshTokens: z.record(z.string(), usedRefreshRecord),
  /** Seconds since epoch each client was last seen, for eviction. Files from before D-022 have none. */
  clientLastUsed: z.record(z.string(), z.number()).default({}),
})
export type RelayStateData = z.infer<typeof relayState>
const anyVersion = z.object({ version: z.number() })

/** How many damaged state files are kept for a look; the oldest go first. */
export const DAMAGED_KEPT = 3
const DAMAGED = /^relay-state\.damaged-.*\.json$/

export function emptyState(): RelayStateData {
  return {
    version: STATE_VERSION,
    clients: {},
    refreshTokens: {},
    usedRefreshTokens: {},
    clientLastUsed: {},
  }
}

export interface StateStore {
  load(): RelayStateData
  save(state: RelayStateData): void
}

/** In-memory store, for tests. */
export class MemoryStateStore implements StateStore {
  private snapshot = JSON.stringify(emptyState())
  load(): RelayStateData {
    return JSON.parse(this.snapshot) as RelayStateData
  }
  save(state: RelayStateData): void {
    this.snapshot = JSON.stringify(state)
  }
}

export interface FileStateStoreOptions {
  /** Milliseconds since epoch; injectable for tests. */
  now?: () => number
  /** Where event lines go; default stderr. A line names files, never what is in them. */
  log?: (line: string) => void
}

export class FileStateStore implements StateStore {
  private readonly file: string
  private readonly now: () => number

  constructor(
    private readonly dir: string,
    private readonly opts: FileStateStoreOptions = {}
  ) {
    this.now = opts.now ?? Date.now
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Refresh-token and client-secret digests live here. A directory that was
    // made earlier with a looser mode is refused rather than silently used.
    assertOwnerOnly(dir, "relay state directory")
    this.file = join(dir, "relay-state.json")
  }

  /**
   * The saved state. A damaged file is set aside whole and the relay starts
   * empty (D-024): nothing is picked out of it, because half a file could keep
   * a grant and lose the record that it was revoked. Empty means that every
   * client signs in again.
   */
  load(): RelayStateData {
    let raw: string | undefined
    try {
      raw = readFileSync(this.file, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
    const saved = raw === undefined ? emptyState() : this.parse(raw)
    if (!saved) this.setAside()
    const state = saved ?? emptyState()
    // Said at every start until someone has signed in, so relay-status.sh,
    // which reads the log, still finds it after the container is recreated.
    const damaged = this.damaged().at(-1)
    const signedIn = [state.refreshTokens, state.usedRefreshTokens].some(
      (t) => Object.keys(t).length > 0
    )
    if (damaged !== undefined && !signedIn) {
      this.log(
        `sign-ins lost: the state file was damaged, so this relay has none; it is kept as ${damaged}. Connect Claude to this relay again`
      )
    }
    return state
  }

  /** The state in a file's text, or undefined if it is damaged. A newer relay's file is neither: it is refused. */
  private parse(raw: string): RelayStateData | undefined {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return undefined
    }
    const version = anyVersion.safeParse(json).data?.version
    if (version !== undefined && version > STATE_VERSION) {
      throw new Error(
        `unsupported relay state version in ${this.file}: a newer relay wrote it; run that version or a later one`
      )
    }
    return relayState.safeParse(json).data
  }

  /** Move the damaged file out of the way, over no earlier one, and keep only the newest few. */
  private setAside(): void {
    const kept = (at: number) =>
      join(
        this.dir,
        `relay-state.damaged-${new Date(at).toISOString().replace(/[:.]/g, "-")}.json`
      )
    let at = this.now()
    while (existsSync(kept(at))) at++
    renameSync(this.file, kept(at))
    for (const old of this.damaged().slice(0, -DAMAGED_KEPT))
      rmSync(join(this.dir, old), { force: true })
  }

  /** The damaged files kept, oldest first. */
  private damaged(): string[] {
    return readdirSync(this.dir)
      .filter((name) => DAMAGED.test(name))
      .sort()
  }

  /** Replace the file, or throw and leave it as it was. */
  save(state: RelayStateData): void {
    const tmp = `${this.file}.tmp-${process.pid}`
    try {
      const fd = openSync(tmp, "w", 0o600)
      try {
        // Not writeSync, which on a nearly full disk writes part and says so
        // only in its result: this goes on until every byte is in, or throws.
        writeFileSync(fd, Buffer.from(JSON.stringify(state)))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, this.file)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
    // The rename lives in the directory: without this, a crash can bring back
    // the old file, and with it a refresh token the client has already replaced.
    // The new file is in place by now, so a failure here is not "not saved".
    try {
      const dirFd = openSync(this.dir, "r")
      try {
        fsyncSync(dirFd)
      } finally {
        closeSync(dirFd)
      }
    } catch (err) {
      this.log(
        `state saved, but a crash could bring back the one before it: ${err instanceof Error ? err.message : "unknown"}`
      )
    }
  }

  private log(line: string): void {
    const stamped = `${new Date(this.now()).toISOString()} ${line}`
    if (this.opts.log) this.opts.log(stamped)
    else process.stderr.write(`mcp-relay: ${stamped}\n`)
  }
}
