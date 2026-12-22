import type { PrivateKey, PublicKey } from "openpgp"

// What `@protontech/drive-sdk` imports from `@protontech/crypto`, its peer dependency. Proton's
// package is GPL-3.0, which eido's licence cannot take in, so this one stands in for it: the four
// things the SDK imports at run time, and the types its declarations name. Nothing here is copied
// from Proton's package. `packages/proton-drive` installs it under Proton's name (ADR 0022).

/** What checking a signature came to. The numbers are the SDK's. */
export const VERIFICATION_STATUS = {
  NOT_SIGNED: 0,
  SIGNED_AND_VALID: 1,
  SIGNED_AND_INVALID: 2,
} as const
export type VERIFICATION_STATUS =
  (typeof VERIFICATION_STATUS)[keyof typeof VERIFICATION_STATUS]

export type PrivateKeyReference = PrivateKey
export type PublicKeyReference = PublicKey
export type SessionKey = {
  data: Uint8Array<ArrayBuffer>
  algorithm: string | null
  aeadAlgorithm?: string
}
/** The SDK's optional crypto proxy. eido gives it `openPgpReader` instead, so it has no members. */
export type CryptoApiInterface = Record<string, never>
