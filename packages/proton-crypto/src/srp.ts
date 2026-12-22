import { createHash, randomBytes } from "node:crypto"
import { hash as bcrypt } from "bcryptjs"
import { readCleartextMessage, readKey, verify } from "openpgp"

// Proton's SRP, client side: it proves knowledge of a share link's password without sending it,
// and checks that the server knew its verifier. Written from Proton's `go-srp` (MIT, Copyright (c)
// 2019 Proton Technologies AG), which also holds the key that signs every modulus. Numbers are
// little-endian. The test vectors come from Proton's own web implementation.

/** The key Proton signs SRP moduli with, from `go-srp`. */
const MODULUS_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

xjMEXAHLgxYJKwYBBAHaRw8BAQdAFurWXXwjTemqjD7CXjXVyKf0of7n9Ctm
L8v9enkzggHNEnByb3RvbkBzcnAubW9kdWx1c8J3BBAWCgApBQJcAcuDBgsJ
BwgDAgkQNQWFxOlRjyYEFQgKAgMWAgECGQECGwMCHgEAAPGRAP9sauJsW12U
MnTQUZpsbJb53d0Wv55mZIIiJL2XulpWPQD/V6NglBd96lZKBmInSXX/kXat
Sv+y0io+LR8i2+jV+AbOOARcAcuDEgorBgEEAZdVAQUBAQdAeJHUz1c9+KfE
kSIgcBRE3WuXC4oj5a2/U3oASExGDW4DAQgHwmEEGBYIABMFAlwBy4MJEDUF
hcTpUY8mAhsMAAD/XQD8DxNI6E78meodQI+wLsrKLeHn32iLvUqJbVDhfWSU
WO4BAMcm1u02t4VKw++ttECPt+HUgPUq5pqQWe5Q2cW4TMsE
=Y4Mw
-----END PGP PUBLIC KEY BLOCK-----`

const BYTES = 256
const GENERATOR = 2n

/** The only versions a share link uses; older ones mix in a user name. */
const SUPPORTED: readonly number[] = [3, 4]

const toInt = (bytes: Uint8Array): bigint =>
  BigInt(`0x${Buffer.from(bytes).reverse().toString("hex") || "0"}`)

function fromInt(value: bigint): Buffer {
  const hex = value.toString(16).padStart(BYTES * 2, "0")
  return Buffer.from(hex, "hex").reverse()
}

function power(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let square = base % modulus
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) result = (result * square) % modulus
    square = (square * square) % modulus
  }
  return result
}

const mod = (value: bigint, modulus: bigint): bigint =>
  ((value % modulus) + modulus) % modulus

/** Four SHA-512 digests of `parts`, each with its own last byte: 256 bytes. */
function expand(...parts: Uint8Array[]): Buffer {
  return Buffer.concat(
    [0, 1, 2, 3].map((index) => {
      const digest = createHash("sha512")
      for (const part of parts) digest.update(part)
      return digest.update(Buffer.of(index)).digest()
    })
  )
}

const STANDARD =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BCRYPT =
  "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

/** bcrypt's own base64 of a 16-byte salt. */
function bcryptSalt(salt: Uint8Array): string {
  if (salt.length !== 16) throw new Error("the SRP salt is not 16 bytes")
  const encoded = Buffer.from(salt)
    .toString("base64")
    .replaceAll("=", "")
    .replace(/./g, (char) => BCRYPT.charAt(STANDARD.indexOf(char)))
  return `$2y$10$${encoded}`
}

/** The modulus Proton signed. Anything it did not sign is refused: a weak one would leak the password. */
async function readModulus(signed: string): Promise<Uint8Array> {
  const message = await readCleartextMessage({ cleartextMessage: signed })
  const checked = await verify({
    message,
    verificationKeys: await readKey({ armoredKey: MODULUS_KEY }),
    // The key is from 2019 and signs with the date it was used, so its own expiry is not checked.
    date: null,
    expectSigned: true,
  })
  const [signature] = checked.signatures
  await signature?.verified
  const modulus = Buffer.from(message.getText().trim(), "base64")
  const value = toInt(modulus)
  if (
    signature === undefined ||
    modulus.length !== BYTES ||
    value >> BigInt(BYTES * 8 - 1) !== 1n ||
    value % 8n !== 3n
  )
    throw new Error("the SRP modulus is not one Proton would send")
  return modulus
}

export type SrpProofs = {
  expectedServerProof: string
  clientProof: string
  clientEphemeral: string
}

/** The proofs for one handshake, as the SDK's `SRPModule.getSrp` wants them, all base64. */
export async function getSrp(
  version: number,
  signedModulus: string,
  serverEphemeral: string,
  salt: string,
  password: string,
  random: () => Uint8Array = () => randomBytes(BYTES)
): Promise<SrpProofs> {
  if (!SUPPORTED.includes(version))
    throw new Error("this share link uses an old kind of password")
  const modulusBytes = await readModulus(signedModulus)
  const modulus = toInt(modulusBytes)
  const serverBytes = Buffer.from(serverEphemeral, "base64")
  const server = toInt(serverBytes)
  if (serverBytes.length !== BYTES || server <= 1n || server >= modulus - 1n)
    throw new Error("the server's SRP value is out of range")

  const crypted = await bcrypt(
    password,
    bcryptSalt(
      Buffer.concat([Buffer.from(salt, "base64"), Buffer.from("proton")])
    )
  )
  const secret = toInt(expand(Buffer.from(crypted), modulusBytes))
  const multiplier = toInt(expand(fromInt(GENERATOR), modulusBytes)) % modulus

  for (;;) {
    const own = toInt(random()) % (modulus - 1n)
    const client = power(GENERATOR, own, modulus)
    const clientBytes = fromInt(client)
    const scramble = toInt(expand(clientBytes, serverBytes))
    // Both are as likely as guessing the secret; the protocol wants another try.
    if (own <= BigInt(BYTES * 8) || scramble === 0n) continue
    const base = mod(
      server - multiplier * power(GENERATOR, secret, modulus),
      modulus
    )
    const shared = fromInt(
      power(base, (scramble * secret + own) % (modulus - 1n), modulus)
    )
    const clientProof = expand(clientBytes, serverBytes, shared)
    return {
      clientEphemeral: clientBytes.toString("base64"),
      clientProof: clientProof.toString("base64"),
      expectedServerProof: expand(clientBytes, clientProof, shared).toString(
        "base64"
      ),
    }
  }
}

/** The password a share link's key is locked with: the last 31 characters of a bcrypt hash. */
export async function computeKeyPassword(
  password: string,
  salt: string
): Promise<string> {
  const hashed = await bcrypt(password, bcryptSalt(Buffer.from(salt, "base64")))
  return hashed.slice(29)
}
