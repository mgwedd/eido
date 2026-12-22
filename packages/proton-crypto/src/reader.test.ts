import {
  createMessage,
  decryptKey,
  encrypt,
  encryptSessionKey,
  generateKey,
  readPrivateKey,
  sign,
  type PrivateKey,
} from "openpgp"
import { beforeAll, describe, expect, it } from "vitest"
import { VERIFICATION_STATUS } from "./index.ts"
import { openPgpReader, ReadOnlyCryptoError } from "./reader.ts"
import { computeSHA256 } from "./subtle/hash.ts"
import { importKey, signData } from "./subtle/hmac.ts"

const { NOT_SIGNED, SIGNED_AND_VALID, SIGNED_AND_INVALID } = VERIFICATION_STATUS
const bytes = (text: string) => new Uint8Array(Buffer.from(text))
const text = (data: Uint8Array) => Buffer.from(data).toString("utf8")
const secret = {
  data: Uint8Array.from({ length: 32 }, (_, index) => index),
  algorithm: "aes256" as const,
}

async function makeKey(passphrase: string) {
  const { privateKey } = await generateKey({
    userIDs: [{ name: "Test" }],
    type: "ecc",
    curve: "ed25519Legacy",
    passphrase,
    format: "armored",
  })
  return {
    armored: privateKey,
    key: await decryptKey({
      privateKey: await readPrivateKey({ armoredKey: privateKey }),
      passphrase,
    }),
  }
}

// openpgp declares these results through a streams package that eido does not install.
async function asText(result: Promise<unknown>): Promise<string> {
  const value = await result
  if (typeof value !== "string") throw new Error("not text")
  return value
}
async function asBytes(
  result: Promise<unknown>
): Promise<Uint8Array<ArrayBuffer>> {
  const value = await result
  if (!(value instanceof Uint8Array)) throw new Error("not bytes")
  return new Uint8Array(value)
}
const message = (body: string) => createMessage({ binary: bytes(body) })

let own: PrivateKey
let other: PrivateKey
let armoredOwn: string
beforeAll(async () => {
  const made = await makeKey("a passphrase")
  own = made.key
  armoredOwn = made.armored
  other = (await makeKey("another")).key
})

describe("reading", () => {
  it("unlocks a key with its passphrase, and not with another", async () => {
    const key = await openPgpReader.decryptKey(armoredOwn, "a passphrase")
    expect(key.getFingerprint()).toBe(own.getFingerprint())
    await expect(
      openPgpReader.decryptKey(armoredOwn, "wrong")
    ).rejects.toThrow()
  })

  it("opens a message with a key, and says who signed it", async () => {
    const armored = await asText(
      encrypt({
        message: await message("hello"),
        encryptionKeys: own,
        signingKeys: own,
      })
    )
    expect(text(await openPgpReader.decryptArmored(armored, own))).toBe("hello")
    expect(
      await openPgpReader.decryptArmoredAndVerify(armored, [own], own)
    ).toMatchObject({ verified: SIGNED_AND_VALID })
    const wrong = await openPgpReader.decryptArmoredAndVerify(
      armored,
      own,
      other
    )
    expect(wrong.verified).toBe(SIGNED_AND_INVALID)
    expect(wrong.verificationErrors).toHaveLength(1)
    await expect(openPgpReader.decryptArmored(armored, other)).rejects.toThrow()
  })

  it("opens a message with a password", async () => {
    const armored = await asText(
      encrypt({ message: await message("locked"), passwords: "pw" })
    )
    expect(
      text(await openPgpReader.decryptArmoredWithPassword(armored, "pw"))
    ).toBe("locked")
    await expect(
      openPgpReader.decryptArmoredWithPassword(armored, "no")
    ).rejects.toThrow()
  })

  it("takes a session key out of a packet and opens a block with it", async () => {
    const packet = await asBytes(
      encryptSessionKey({ ...secret, encryptionKeys: own, format: "binary" })
    )
    const found = await openPgpReader.decryptSessionKey(packet, own)
    expect(found).toEqual(secret)
    const block = await asBytes(
      encrypt({
        message: await message("a block"),
        sessionKey: secret,
        format: "binary",
      })
    )
    const plain = await openPgpReader.decryptAndVerifyDetached(
      block,
      undefined,
      { data: found.data, algorithm: null }
    )
    expect(text(plain.data)).toBe("a block")
    expect(plain.verified).toBe(NOT_SIGNED)
    expect(
      text((await openPgpReader.decryptAndVerify(block, found, own)).data)
    ).toBe("a block")
    await expect(
      openPgpReader.decryptAndVerify(
        block,
        { data: found.data, algorithm: "tripledes" },
        own
      )
    ).rejects.toThrow("unknown cipher")
  })

  it("takes a session key out of armored text", async () => {
    const armored = await asText(
      encryptSessionKey({ ...secret, encryptionKeys: own })
    )
    expect(await openPgpReader.decryptArmoredSessionKey(armored, own)).toEqual(
      secret
    )
  })

  it("checks a signature kept apart from what it signs", async () => {
    const signed = async (body: string) => ({
      armored: await asText(
        sign({ message: await message(body), signingKeys: own, detached: true })
      ),
      binary: await asBytes(
        sign({
          message: await message(body),
          signingKeys: own,
          detached: true,
          format: "binary",
        })
      ),
    })
    const signature = await signed("signed")
    const data = bytes("signed")
    const { verify, verifyArmored } = openPgpReader
    expect((await verify(data, signature.binary, own)).verified).toBe(
      SIGNED_AND_VALID
    )
    expect((await verifyArmored(data, signature.armored, [own])).verified).toBe(
      SIGNED_AND_VALID
    )
    expect(
      (await verifyArmored(bytes("changed"), signature.armored, own)).verified
    ).toBe(SIGNED_AND_INVALID)

    const sealed = await encrypt({
      message: await message("signed"),
      sessionKey: secret,
      format: "object",
    })
    const armored = sealed.armor()
    expect(
      await openPgpReader.decryptArmoredAndVerifyDetached(
        armored,
        signature.armored,
        secret,
        own
      )
    ).toMatchObject({ verified: SIGNED_AND_VALID })
    expect(
      await openPgpReader.decryptArmoredAndVerifyDetached(
        armored,
        undefined,
        secret,
        own
      )
    ).toMatchObject({ verified: NOT_SIGNED })
    expect(
      await openPgpReader.decryptAndVerifyDetached(
        await asBytes(
          encrypt({
            message: await message("signed"),
            sessionKey: secret,
            format: "binary",
          })
        ),
        signature.binary,
        secret,
        own
      )
    ).toMatchObject({ verified: SIGNED_AND_VALID })
  })

  it("hashes a block", async () => {
    expect(Buffer.from(await computeSHA256(bytes("abc"))).toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
  })
})

describe("writing", () => {
  it("is not there: whatever is not a decrypt or a verify throws", () => {
    const writes = Object.entries(openPgpReader).filter(
      ([name]) => !/^(decrypt|verify)/.test(name)
    )
    expect(writes.length).toBeGreaterThan(10)
    for (const [, operation] of writes)
      expect(operation as () => never).toThrow(ReadOnlyCryptoError)
    expect(importKey).toThrow(ReadOnlyCryptoError)
    expect(signData).toThrow(ReadOnlyCryptoError)
  })
})
