import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { secureDatabase } from "./data-perms"
import type { Vault, VaultKey } from "./vault/vault"

// Files the gate keeps apart from its control database, because what they hold must be gone for good
// once it is deleted. No backup copies them, each row is sealed with a key from the gate vault, and
// a deleted row is overwritten.

/**
 * Reads the key that seals a file's rows, and makes it when the file has none. Once it is read it is
 * kept while the gate runs, so the file stays readable when the keychain locks after that. `holds`
 * says whether the file has rows that only the old key opens.
 */
export function sealingKey(
  vault: Vault,
  name: VaultKey,
  holds: () => boolean
): () => Promise<Buffer> {
  const readKey = async (): Promise<Buffer> => {
    let secret = await vault.get(name)
    if (secret === undefined) {
      // A key that is missing for a moment must not cost the owner what it sealed.
      if (holds()) throw new Error("the sealing key is missing")
      secret = randomBytes(32).toString("hex")
      await vault.set(name, secret)
    }
    if (!/^[0-9a-f]{64}$/.test(secret))
      throw new Error("the sealing key is not usable")
    return Buffer.from(secret, "hex")
  }
  // One read at a time, and a failed one is tried again on the next call.
  let key: Promise<Buffer> | undefined
  return () => {
    key ??= readKey().catch((error: unknown) => {
      key = undefined
      throw error
    })
    return key
  }
}

/** Seals a value for one row: `bound` names the row, and the value opens for no other. */
export function seal(key: Buffer, bound: string, value: unknown): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(bound))
  const body = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

/** The value in a sealed row, or undefined when this key did not seal it for this row. */
export function unseal(key: Buffer, bound: string, sealed: unknown): unknown {
  if (!(sealed instanceof Uint8Array)) return undefined
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      sealed.subarray(0, 12),
      { authTagLength: 16 }
    )
    decipher.setAAD(Buffer.from(bound))
    decipher.setAuthTag(sealed.subarray(12, 28))
    const body = Buffer.concat([
      decipher.update(sealed.subarray(28)),
      decipher.final(),
    ])
    return JSON.parse(body.toString("utf8"))
  } catch {
    return undefined
  }
}

/** SQLITE_CORRUPT and SQLITE_NOTADB. */
const BROKEN = new Set([11, 26])
class BrokenFile extends Error {}

function prepareFile(db: DatabaseSync, tables: string): void {
  // Asked before anything is written: the journal mode is kept in the file.
  const version = Number(
    db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0
  )
  if (version > 1) throw new Error("a newer eido wrote this file")
  // Deleted pages are overwritten, and no log file keeps an older copy of them.
  db.exec("PRAGMA secure_delete = ON")
  db.exec("PRAGMA journal_mode = DELETE")
  if (version === 0)
    db.exec(`
    BEGIN IMMEDIATE;
    ${tables}
    PRAGMA user_version = 1;
    COMMIT;`)
  const [check] = db.prepare("PRAGMA quick_check(1)").all()
  if (check?.["quick_check"] !== "ok") throw new BrokenFile("damaged")
}

function openFile(path: string, tables: string): DatabaseSync {
  secureDatabase(path)
  const db = new DatabaseSync(path)
  try {
    prepareFile(db, tables)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

const isBroken = (error: unknown): boolean =>
  error instanceof BrokenFile ||
  (error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    BROKEN.has(error.errcode & 0xff))

/**
 * An update's trial start (ADR 0029): opens the file and brings it up to this version, or throws.
 * Nothing is swept, and a damaged file is left as it is: a live start puts a new one in its place.
 */
export function trySealedFile(path: string, tables: string): void {
  try {
    openFile(path, tables).close()
  } catch (error) {
    if (!isBroken(error)) throw error
  }
}

/**
 * Opens the file that only the gate's user reads, with these tables when it is new. A damaged one
 * can bring nothing back for sure, so a new one takes its place, and with `instead` if they differ.
 */
export function openSealedFile(
  path: string,
  tables: string,
  instead = tables
): DatabaseSync {
  try {
    return openFile(path, tables)
  } catch (error) {
    if (!isBroken(error)) throw error
    rmSync(path)
    rmSync(`${path}-journal`, { force: true })
    return openFile(path, instead)
  }
}
