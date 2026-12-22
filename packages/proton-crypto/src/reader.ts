import {
  decrypt,
  decryptKey,
  createMessage,
  decryptSessionKeys,
  readMessage,
  readPrivateKey,
  readSignature,
  verify,
  type PrivateKey,
  type PublicKey,
  type SessionKey as CipherKey,
} from "openpgp"
import { VERIFICATION_STATUS, type SessionKey } from "./index.ts"

/** Thrown for every operation that would make, change or sign something. */
export class ReadOnlyCryptoError extends Error {
  constructor(operation: string) {
    super(`eido reads Proton Drive only: ${operation} is not available`)
    this.name = "ReadOnlyCryptoError"
  }
}

type Bytes = Uint8Array<ArrayBuffer>
type Keys<K> = K | K[]
type Verified = {
  data: Bytes
  verified: VERIFICATION_STATUS
  verificationErrors?: Error[]
}

const list = <T>(value: Keys<T> | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value]

async function check(
  signatures: readonly { verified: Promise<true> }[]
): Promise<Pick<Verified, "verified" | "verificationErrors">> {
  if (signatures.length === 0)
    return { verified: VERIFICATION_STATUS.NOT_SIGNED }
  const settled = await Promise.allSettled(signatures.map((s) => s.verified))
  if (settled.some((result) => result.status === "fulfilled"))
    return { verified: VERIFICATION_STATUS.SIGNED_AND_VALID }
  return {
    verified: VERIFICATION_STATUS.SIGNED_AND_INVALID,
    verificationErrors: settled.flatMap((result) =>
      result.status === "rejected" ? [new Error(String(result.reason))] : []
    ),
  }
}

const CIPHERS = ["aes128", "aes192", "aes256"] as const

/** The key as openpgp takes it. A v6 session key packet names no cipher; Drive's are AES-256. */
function cipherKey({ data, algorithm }: SessionKey): CipherKey {
  const named = algorithm ?? "aes256"
  const cipher = CIPHERS.find((name) => name === named)
  if (cipher === undefined) throw new Error("the file uses an unknown cipher")
  return { data, algorithm: cipher }
}

/** Decrypts one message with whichever secret is given, checking its signature against `verify`. */
async function open(options: {
  message: { armored: string } | { binary: Bytes }
  sessionKey?: SessionKey
  keys?: Keys<PrivateKey>
  password?: string
  verify?: Keys<PublicKey>
  signature?: { armored: string } | { binary: Bytes }
}): Promise<Verified> {
  const { message, sessionKey, signature } = options
  const result = await decrypt({
    message:
      "armored" in message
        ? await readMessage({ armoredMessage: message.armored })
        : await readMessage({ binaryMessage: message.binary }),
    format: "binary",
    ...(sessionKey === undefined ? {} : { sessionKeys: cipherKey(sessionKey) }),
    ...(options.keys === undefined ? {} : { decryptionKeys: options.keys }),
    ...(options.password === undefined ? {} : { passwords: options.password }),
    ...(options.verify === undefined
      ? {}
      : { verificationKeys: options.verify }),
    ...(signature === undefined
      ? {}
      : {
          signature:
            "armored" in signature
              ? await readSignature({ armoredSignature: signature.armored })
              : await readSignature({ binarySignature: signature.binary }),
        }),
  })
  const data: unknown = result.data
  if (!(data instanceof Uint8Array)) throw new Error("no bytes were decrypted")
  return {
    data: new Uint8Array(data),
    ...(await check(result.signatures)),
  }
}

async function sessionKeyFrom(
  message: Parameters<typeof decryptSessionKeys>[0]["message"],
  decryptionKeys: Keys<PrivateKey>
): Promise<SessionKey> {
  const [found] = await decryptSessionKeys({ message, decryptionKeys })
  if (found === undefined) throw new Error("no session key could be decrypted")
  return { data: new Uint8Array(found.data), algorithm: found.algorithm }
}

/** `data` signed separately: the same check, over bytes that are not encrypted. */
async function verifyDetached(
  data: Bytes,
  signature: { armored: string } | { binary: Bytes },
  verificationKeys: Keys<PublicKey>
): Promise<Pick<Verified, "verified" | "verificationErrors">> {
  const result = await verify({
    message: await createMessage({ binary: data }),
    signature:
      "armored" in signature
        ? await readSignature({ armoredSignature: signature.armored })
        : await readSignature({ binarySignature: signature.binary }),
    verificationKeys: list(verificationKeys),
    format: "binary",
  })
  return check(result.signatures)
}

const refuse = (operation: string) => (): never => {
  throw new ReadOnlyCryptoError(operation)
}

/**
 * The SDK's `OpenPGPCrypto` with only its reading half. Everything that encrypts, signs or makes a
 * key throws, so no code path in the SDK can upload, rename, share or create anything with it.
 */
export const openPgpReader = {
  decryptKey: async (
    armoredKey: string,
    passphrase: string
  ): Promise<PrivateKey> =>
    decryptKey({
      privateKey: await readPrivateKey({ armoredKey }),
      passphrase,
    }),

  decryptSessionKey: async (
    data: Bytes,
    decryptionKeys: Keys<PrivateKey>
  ): Promise<SessionKey> =>
    sessionKeyFrom(await readMessage({ binaryMessage: data }), decryptionKeys),

  decryptArmoredSessionKey: async (
    armoredMessage: string,
    decryptionKeys: Keys<PrivateKey>
  ): Promise<SessionKey> =>
    sessionKeyFrom(await readMessage({ armoredMessage }), decryptionKeys),

  decryptAndVerify: (
    data: Bytes,
    sessionKey: SessionKey,
    verificationKeys: Keys<PublicKey>
  ): Promise<Verified> =>
    open({ message: { binary: data }, sessionKey, verify: verificationKeys }),

  decryptAndVerifyDetached: (
    data: Bytes,
    signature: Bytes | undefined,
    sessionKey: SessionKey,
    verificationKeys?: Keys<PublicKey>
  ): Promise<Verified> =>
    open({
      message: { binary: data },
      sessionKey,
      verify: list(verificationKeys),
      ...(signature === undefined ? {} : { signature: { binary: signature } }),
    }),

  decryptArmored: async (
    armoredData: string,
    decryptionKeys: Keys<PrivateKey>
  ): Promise<Bytes> =>
    (await open({ message: { armored: armoredData }, keys: decryptionKeys }))
      .data,

  decryptArmoredAndVerify: (
    armoredData: string,
    decryptionKeys: Keys<PrivateKey>,
    verificationKeys: Keys<PublicKey>
  ): Promise<Verified> =>
    open({
      message: { armored: armoredData },
      keys: decryptionKeys,
      verify: verificationKeys,
    }),

  decryptArmoredAndVerifyDetached: (
    armoredData: string,
    armoredSignature: string | undefined,
    sessionKey: SessionKey,
    verificationKeys: Keys<PublicKey>
  ): Promise<Verified> =>
    open({
      message: { armored: armoredData },
      sessionKey,
      verify: verificationKeys,
      ...(armoredSignature === undefined
        ? {}
        : { signature: { armored: armoredSignature } }),
    }),

  decryptArmoredWithPassword: async (
    armoredData: string,
    password: string
  ): Promise<Bytes> =>
    (await open({ message: { armored: armoredData }, password })).data,

  verify: (
    data: Bytes,
    signature: Bytes,
    verificationKeys: Keys<PublicKey>
  ): Promise<Pick<Verified, "verified" | "verificationErrors">> =>
    verifyDetached(data, { binary: signature }, verificationKeys),

  verifyArmored: (
    data: Bytes,
    armoredSignature: string,
    verificationKeys: Keys<PublicKey>
  ): Promise<Pick<Verified, "verified" | "verificationErrors">> =>
    verifyDetached(data, { armored: armoredSignature }, verificationKeys),

  generatePassphrase: refuse("generatePassphrase"),
  generateSessionKey: refuse("generateSessionKey"),
  generateKey: refuse("generateKey"),
  encryptSessionKey: refuse("encryptSessionKey"),
  encryptSessionKeyWithPassword: refuse("encryptSessionKeyWithPassword"),
  encryptArmored: refuse("encryptArmored"),
  encryptAndSign: refuse("encryptAndSign"),
  encryptAndSignArmored: refuse("encryptAndSignArmored"),
  encryptAndSignDetached: refuse("encryptAndSignDetached"),
  encryptAndSignDetachedArmored: refuse("encryptAndSignDetachedArmored"),
  sign: refuse("sign"),
  signArmored: refuse("signArmored"),
}
