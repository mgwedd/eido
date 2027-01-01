import { DatabaseSync } from "node:sqlite"
import { reject } from "./approvals"
import { openControlDb } from "./control-db"
import { revokeCredential } from "./credentials"
import { startSession } from "./sessions"
import {
  MAIL_OPS,
  auditRows,
  manifest,
  signedPin,
  testAuthenticator,
} from "./test-fixtures"
import type { AuditRow } from "./test-fixtures"

// Test support for the two-process tests (packages/core/src/planes): the harness runs this file
// by path, as its own process, to seed a temp control DB before the gate starts and to read it
// afterwards. Nothing imports it from outside the gate, so gate internals stay private.

/** Pins the synthetic mail connector, so email.send is approval tier and email.draft auto. */
export function seedControlDb(path: string): void {
  const db = openControlDb(path)
  try {
    signedPin(db, manifest("gmail", MAIL_OPS), "owner")
  } finally {
    db.close()
  }
}

export type ControlDbView = { audit: AuditRow[]; intentIds: string[] }

/** The audit rows and intent ids, read without writing. */
export function inspectControlDb(path: string): ControlDbView {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return {
      audit: auditRows(db),
      intentIds: db
        .prepare("SELECT id FROM intents ORDER BY rowid")
        .all()
        .map((row) => String(row["id"])),
    }
  } finally {
    db.close()
  }
}

/** The owner's reject of a pending intent, as the approval path will record it. */
export function rejectIntent(path: string, intentId: string): string {
  const db = openControlDb(path)
  try {
    return JSON.stringify(reject(db, intentId, "other"))
  } finally {
    db.close()
  }
}

/** A new device signed in as the owner: its credential id and the web session it carries. */
export function signInDevice(path: string): {
  device: string
  webSession: string
} {
  const db = openControlDb(path)
  try {
    const at = new Date()
    const { credentialId, publicKey } = testAuthenticator()
    db.prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    ).run(credentialId, publicKey, at.toISOString())
    const { webSessionToken } = startSession(db, credentialId, at)
    return { device: credentialId, webSession: webSessionToken }
  } finally {
    db.close()
  }
}

/** The owner's removal of a device, as Settings records it. */
export function removeDevice(path: string, device: string): string {
  const db = openControlDb(path)
  try {
    return JSON.stringify(revokeCredential(db, "admin", device))
  } finally {
    db.close()
  }
}

const USAGE =
  "usage: seed|inspect|reject|sign-in|remove-device <control db path> [intent or device id]"

/** Runs one command, named in `USAGE`; returns the JSON line to print. */
export function runTool(args: readonly string[]): string {
  const [command, path, id] = args
  if (path === undefined) {
    throw new Error(USAGE)
  }
  switch (command) {
    case "reject":
      return rejectIntent(path, id ?? "")
    case "sign-in":
      return JSON.stringify(signInDevice(path))
    case "remove-device":
      return removeDevice(path, id ?? "")
    case "seed":
      seedControlDb(path)
      return JSON.stringify({ seeded: path })
    case "inspect":
      return JSON.stringify(inspectControlDb(path))
    default:
      throw new Error(`unknown command ${String(command)}`)
  }
}

if (import.meta.main) {
  process.stdout.write(`${runTool(process.argv.slice(2))}\n`)
}
