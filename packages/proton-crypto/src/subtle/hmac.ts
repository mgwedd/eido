import { ReadOnlyCryptoError } from "../reader.ts"

// The SDK keys an HMAC only to name a new or renamed file, which eido never does.

export function importKey(): never {
  throw new ReadOnlyCryptoError("importKey")
}

export function signData(): never {
  throw new ReadOnlyCryptoError("signData")
}
