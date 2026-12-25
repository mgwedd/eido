import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { GateAccessRules } from "@eido/schemas"
import {
  attachControlCheckpoint,
  MemoryControlStore,
} from "../control-checkpoint"
import type { ControlCheckpoint } from "../control-checkpoint"
import { openControlDb } from "../control-db"
import { beginRegistration, registerCredential } from "../credentials"
import type { OwnerTable } from "../owner-table"
import {
  assertion,
  registration,
  testAuthenticator,
  WEBAUTHN,
} from "../test-fixtures"
import { accessHash, accessLayers, accessTable } from "./layers"

// A gate as it runs on the Mac: a database file, the protected record beside it, and one enrolled
// passkey. A test can stop it, change the file behind its back, and start it again.

export type Prepared = {
  id: string
  purpose: string
  target: string
  payloadHash: string
  nonce: string
}

export type GuardedGate = {
  dbPath: string
  readonly db: DatabaseSync
  store: MemoryControlStore
  credentialId: string
  /** The passkey's answer to a prepared control change. */
  sign: (prepared: Prepared) => {
    id: string
    nonce: string
    assertion: ReturnType<typeof assertion>
  }
  /** Signs a whole settings value through its real ceremony. */
  set: <T>(table: OwnerTable<T>, value: T) => void
  /** Signs new access rules in place of the ones in force. */
  open: (rules: GateAccessRules) => void
  stop: () => void
  start: () => void
  /** Why authority reads are denied, or undefined. */
  denied: () => string | undefined
  cleanup: () => void
}

export function guardedGate(): GuardedGate {
  const dir = mkdtempSync(join(tmpdir(), "eido-access-"))
  const dbPath = join(dir, "eido-control.db")
  const store = new MemoryControlStore()
  const owner = testAuthenticator()
  let db = openControlDb(dbPath)
  let guard: ControlCheckpoint = attachControlCheckpoint(db, { store })
  const start = () => {
    db = openControlDb(dbPath)
    guard = attachControlCheckpoint(db, { store })
  }
  const stop = () => {
    guard.close()
    if (db.isOpen) db.close()
  }
  const begun = beginRegistration(db, "admin")
  if (!begun.ok) throw new Error("enrolment refused")
  if (
    !registerCredential(
      db,
      WEBAUTHN,
      "admin",
      registration(owner, begun.challenge)
    ).ok
  )
    throw new Error("enrolment refused")
  const gate: GuardedGate = {
    dbPath,
    get db() {
      return db
    },
    store,
    credentialId: owner.credentialId,
    sign: ({ id, purpose, target, payloadHash, nonce }) => ({
      id,
      nonce,
      assertion: assertion(
        owner,
        createHash("sha256")
          .update(
            JSON.stringify([
              "eido.control.v1",
              purpose,
              target,
              id,
              payloadHash,
              nonce,
            ])
          )
          .digest("base64url")
      ),
    }),
    set: (table, value) => {
      const prepared = table.prepare(db, value)
      table.set(db, value, { config: WEBAUTHN, request: gate.sign(prepared) })
    },
    open: (rules) => {
      gate.set(accessTable, {
        rules,
        replaces: accessHash(accessLayers(db)),
      })
    },
    stop,
    start,
    denied: () => guard.denied(),
    cleanup: () => {
      stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  return gate
}
