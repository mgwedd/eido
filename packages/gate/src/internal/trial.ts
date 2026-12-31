import type { Server } from "node:http"
import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { trialReply } from "@eido/schemas"
import type { StackTrial } from "@eido/schemas"
import { verifyChain } from "./audit"
import {
  MemoryControlStore,
  attachControlCheckpoint,
} from "./control-checkpoint"
import type { ControlStore } from "./control-checkpoint"
import { tryCleanFile } from "./clean/store"
import { tryStandInsFile } from "./stand-ins/store"
import { ControlDbTooNew, openControlDb, userVersion } from "./control-db"
import { checkFileHelperCopy } from "./files/file-helper-copy"
import { assertFileHelperInstall } from "./files/file-install"
import { close, createGateServer, hostHeader, listenTcp } from "./http"
import type { Handler, Log, LoopbackHost } from "./http"
import type { PolicyOptions } from "./policy"
import {
  checkVapidKey,
  generateVapidPrivateKey,
  VAPID_KEY,
} from "./push-crypto"
import { loadStartPolicy } from "./runtime"
import { rehearse } from "./transaction"
import type { Vault } from "./vault/vault"
import { checkWebAuthnConfig } from "./webauthn"
import type { WebAuthnConfig } from "./webauthn"

// The gate's trial start (ADR 0029). The updater runs it on the real database while the old
// version is stopped, and may put that database back afterwards, so a trial keeps nothing but the
// migrations: every check is a read, or runs in a transaction that is rolled back. The live
// start's parts that reach out (sockets, the egress proxy, the executor, push, the assistant link,
// the Keychain's writes) are not here at all.

/** How far back a trial walks the audit chain; the live start walks all of it. */
const RECENT_AUDIT_ROWS = 1000

export type TrialInput = {
  dbPath: string
  /** The text cleaner's own file; absent without a vault, which leaves the cleaner off. */
  cleanPath?: string
  /** The list of hidden people, in a file of its own; absent without a vault. */
  standInsPath?: string
  webAuthn: WebAuthnConfig
  policy: PolicyOptions
  /** Unlocks the vault's keychain as the live start does; absent when it is not locked. */
  unlock?: () => Promise<void>
  checkpoint?: { store: () => Pick<ControlStore, "load">; lockPath: string }
  /** Reads only: a trial cannot store a push key it does not find. */
  vault?: () => Pick<Vault, "get">
  pushSubject?: string
  fileHelper?: { path: string; sha256: string; copyParent: string }
}

type Problem = NonNullable<StackTrial["problem"]>
type Outcome = Pick<StackTrial, "ok" | "problem" | "schema">

/**
 * Checks everything a live start needs, in its order, and stops at the first thing that is wrong.
 * `read` gives the configuration, so a setting this version refuses is an answer and not a crash.
 */
export async function tryGate(
  read: () => TrialInput,
  onProblem: (problem: Problem, error: unknown) => void
): Promise<Outcome> {
  let schema = 0
  let db: DatabaseSync | undefined
  let problem: Problem = "settings"
  try {
    const input = read()
    checkWebAuthnConfig(input.webAuthn)
    problem = "checkpoint"
    await input.unlock?.()
    problem = "database"
    const wasBroken = chainIsBroken(input.dbPath)
    db = openControlDb(input.dbPath)
    schema = userVersion(db)
    const chain = verifyChain(db, { last: RECENT_AUDIT_ROWS })
    if (!chain.ok && !wasBroken)
      throw new Error(`the audit chain is broken: ${chain.reason}`)
    if (input.cleanPath !== undefined) tryCleanFile(input.cleanPath)
    if (input.standInsPath !== undefined) tryStandInsFile(input.standInsPath)
    problem = "checkpoint"
    const detach =
      input.checkpoint === undefined
        ? undefined
        : verifyCheckpoint(db, input.checkpoint)
    try {
      problem = "settings"
      const open = db
      rehearse(open, () => loadStartPolicy(open, input.policy))
    } finally {
      detach?.()
    }
    const vault = input.vault?.()
    // A live start makes a missing push key and stores it; a new one here only checks the subject.
    if (input.pushSubject !== undefined)
      checkVapidKey(
        (await vault?.get(VAPID_KEY)) ?? generateVapidPrivateKey(),
        input.pushSubject
      )
    if (input.fileHelper !== undefined) {
      problem = "helper"
      const { copyParent, ...source } = input.fileHelper
      await assertFileHelperInstall(source.path)
      await checkFileHelperCopy(source, copyParent)
    }
    return { ok: true, schema }
  } catch (error) {
    if (error instanceof ControlDbTooNew) schema = error.found
    onProblem(problem, error)
    return { ok: false, problem, schema }
  } finally {
    db?.close()
  }
}

/**
 * Whether the audit chain was broken already, before this version touched the database. The version
 * before starts with it all the same and says so in the app (`activity.chain`), and so will this
 * one: only a chain that a migration broke is a reason not to install it.
 */
function chainIsBroken(path: string): boolean {
  if (!existsSync(path)) return false
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return !verifyChain(db, { last: RECENT_AUDIT_ROWS }).ok
  } catch {
    // Not a log this can read; what is wrong with it shows when it is opened.
    return false
  } finally {
    db?.close()
  }
}

/**
 * Holds the database to its protected record as a live start does. The record is read once and
 * checked from memory, so nothing here can write the Keychain. Returns what releases the lock.
 */
function verifyCheckpoint(
  db: DatabaseSync,
  { store, lockPath }: NonNullable<TrialInput["checkpoint"]>
): () => void {
  const copy = new MemoryControlStore()
  copy.value = store().load()
  const checkpoint = attachControlCheckpoint(db, { store: copy, lockPath })
  const denied = checkpoint.denied()
  if (denied === undefined) return checkpoint.close
  checkpoint.close()
  throw new Error(`the control checkpoint was refused: ${denied}`)
}

/** Answers `GET /trial` on the phone listener's own address, and 503 to everything else. */
export async function serveTrial(
  trial: StackTrial,
  address: { host: LoopbackHost; port: number },
  log: Log
): Promise<{ port: number; close: () => Promise<void> }> {
  // The Host to answer carries the port, known only once the server listens.
  let listenHost = ""
  const handler: Handler = ({ method, path, headers }) => ({
    ...trialReply(trial, listenHost, { method, path, host: headers.host }),
    headers: { "cache-control": "no-store" },
  })
  const server: Server = createGateServer("trial", handler, log)
  const port = await listenTcp(server, address.host, address.port)
  listenHost = hostHeader(address.host, port)
  return { port, close: () => close(server) }
}
