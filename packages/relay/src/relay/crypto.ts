/**
 * Small crypto helpers for the relay: opaque tokens, SHA-256 digests,
 * constant-time comparison and scrypt passphrase hashing.
 *
 * The relay never stores a bearer token, refresh token or passphrase in
 * cleartext. Tokens are stored as SHA-256 digests (they are 256-bit random, so
 * a plain digest is enough), and the owner passphrase as a salted scrypt hash.
 */

import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto"

/** A 256-bit random token, base64url encoded, with an optional readable prefix. */
export function randomToken(prefix = ""): string {
  return prefix + randomBytes(32).toString("base64url")
}

export function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

export function sha256Hex(value: string): string {
  return sha256(value).toString("hex")
}

/** Constant-time equality for two buffers of possibly different length. */
export function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export interface ScryptParams {
  N: number
  r: number
  p: number
}

/** About 100 ms on a current laptop core; 32 MiB of memory. */
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 15, r: 8, p: 1 }

const KEY_LEN = 32

function scryptAsync(
  secret: string,
  salt: Buffer,
  params: ScryptParams
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      secret,
      salt,
      KEY_LEN,
      {
        N: params.N,
        r: params.r,
        p: params.p,
        maxmem: 256 * params.N * params.r,
      },
      (err, key) => (err ? reject(err) : resolve(key))
    )
  })
}

/** Hash a passphrase into the self-describing form `scrypt$N$r$p$salt$hash`. */
export async function hashPassphrase(
  passphrase: string,
  params: ScryptParams = DEFAULT_SCRYPT
): Promise<string> {
  const salt = randomBytes(16)
  const key = await scryptAsync(passphrase, salt, params)
  return [
    "scrypt",
    params.N,
    params.r,
    params.p,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$")
}

/** Parse a stored hash; throws on anything malformed so a bad config fails at startup. */
export function parsePassphraseHash(stored: string): {
  params: ScryptParams
  salt: Buffer
  key: Buffer
} {
  const parts = stored.trim().split("$")
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    throw new Error(
      "owner passphrase hash is not in the form scrypt$N$r$p$salt$hash"
    )
  }
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (
    ![N, r, p].every((n) => Number.isInteger(n) && n > 0) ||
    (N & (N - 1)) !== 0
  ) {
    throw new Error("owner passphrase hash has invalid scrypt parameters")
  }
  const salt = Buffer.from(parts[4] ?? "", "base64url")
  const key = Buffer.from(parts[5] ?? "", "base64url")
  if (salt.length < 16 || key.length !== KEY_LEN) {
    throw new Error("owner passphrase hash has a malformed salt or key")
  }
  return { params: { N, r, p }, salt, key }
}

export async function verifyPassphrase(
  passphrase: string,
  stored: string
): Promise<boolean> {
  const { params, salt, key } = parsePassphraseHash(stored)
  const candidate = await scryptAsync(passphrase, salt, params)
  return safeEqual(candidate, key)
}
