import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { hashCanonicalString } from "./canonical"
import { verifyControlAssertion } from "./control-assertion"
import { controlChallenge } from "./control-ceremony"
import {
  FLAG_UP,
  WEBAUTHN,
  assertion,
  deviceAssertion,
  testAuthenticator,
  testDeviceKey,
} from "./test-fixtures"

type ControlVector = {
  id: string
  purpose: string
  target: string
  approvalId: string
  payload: string
  payloadHash: string
  nonce: string
  challenge: string
  challengeHex: string
}

const { vectors } = JSON.parse(
  readFileSync(
    new URL(
      "../../../schemas/vectors/control-challenge-vectors.json",
      import.meta.url
    ),
    "utf8"
  )
) as { vectors: ControlVector[] } // test fixture owned by this repo, not external input

function vector(id: string): ControlVector {
  const found = vectors.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`no vector ${id}`)
  return found
}

describe("shared control challenge vectors", () => {
  it.each(vectors)("reproduces $id", (v) => {
    expect(hashCanonicalString(v.payload)).toBe(v.payloadHash)
    const challenge = controlChallenge(
      v.purpose,
      v.target,
      v.approvalId,
      v.payloadHash,
      v.nonce
    )
    expect(challenge).toBe(v.challenge)
    expect(Buffer.from(challenge, "base64url").toString("hex")).toBe(
      v.challengeHex
    )
  })
})

describe("verifyControlAssertion", () => {
  const signed = vector("update-install")
  const key = testAuthenticator()
  const good = {
    webAuthn: WEBAUTHN,
    target: signed.target,
    payload: signed.payload,
    approvalId: signed.approvalId,
    nonce: signed.nonce,
    assertion: assertion(key, signed.challenge, { signCount: 7 }),
    credential: { publicKey: key.publicKey, kind: "passkey" },
  }

  it("accepts the owner's signature over exactly these parts and gives its counter", () => {
    expect(verifyControlAssertion(good)).toEqual({ ok: true, signCount: 7 })
  })

  it("accepts a device key only under its own clientData type, and a passkey only under the browser's", () => {
    const device = testDeviceKey()
    const credential = { publicKey: device.publicKey, kind: "device" }
    expect(
      verifyControlAssertion({
        ...good,
        credential,
        assertion: deviceAssertion(device, signed.challenge),
      })
    ).toEqual({ ok: true, signCount: 0 })
    expect(
      verifyControlAssertion({
        ...good,
        credential,
        assertion: assertion(device, signed.challenge),
      })
    ).toEqual({ ok: false, reason: "wrong_type" })
    expect(
      verifyControlAssertion({
        ...good,
        assertion: deviceAssertion(key, signed.challenge),
      })
    ).toEqual({ ok: false, reason: "wrong_type" })
  })

  it.each([
    [
      "payload",
      { payload: signed.payload.replace("b".repeat(40), "c".repeat(40)) },
    ],
    ["target", { target: "enrolment_code" }],
    ["approval id", { approvalId: "00000000-0000-4000-8000-000000000000" }],
    ["nonce", { nonce: "A".repeat(43) }],
  ])("refuses another %s than the one signed", (_name, change) => {
    expect(verifyControlAssertion({ ...good, ...change })).toEqual({
      ok: false,
      reason: "wrong_challenge",
    })
  })

  it("refuses a signature made for another purpose", () => {
    const pin = controlChallenge(
      "manifest.pin",
      signed.target,
      signed.approvalId,
      signed.payloadHash,
      signed.nonce
    )
    expect(
      verifyControlAssertion({ ...good, assertion: assertion(key, pin) })
    ).toEqual({ ok: false, reason: "wrong_challenge" })
  })

  it.each([
    ["another origin", { origin: "https://elsewhere.invalid" }, "wrong_origin"],
    ["a cross-origin frame", { crossOrigin: true }, "wrong_origin"],
    ["another relying party", { rpId: "elsewhere.invalid" }, "wrong_rp_id"],
    ["no touch", { flags: 0 }, "user_not_present"],
    ["no Face ID or passcode", { flags: FLAG_UP }, "user_not_verified"],
  ])("refuses a signature with %s", (_name, ceremony, reason) => {
    expect(
      verifyControlAssertion({
        ...good,
        assertion: assertion(key, signed.challenge, ceremony),
      })
    ).toEqual({ ok: false, reason })
  })

  it("refuses a signature by another key", () => {
    expect(
      verifyControlAssertion({
        ...good,
        credential: {
          publicKey: testAuthenticator().publicKey,
          kind: "passkey",
        },
      })
    ).toEqual({ ok: false, reason: "bad_signature" })
  })

  it.each([
    ["authenticatorData", "AA=="],
    ["authenticatorData", "AAAA"],
    ["clientDataJSON", "AAAA"],
    ["signature", "not base64url!"],
    ["credentialId", ""],
  ])("refuses a malformed %s", (field, value) => {
    expect(
      verifyControlAssertion({
        ...good,
        assertion: { ...good.assertion, [field]: value },
      })
    ).toEqual({ ok: false, reason: "malformed" })
  })

  it("refuses a stored key that is not one", () => {
    expect(
      verifyControlAssertion({
        ...good,
        credential: { publicKey: "", kind: "passkey" },
      })
    ).toEqual({ ok: false, reason: "malformed" })
    expect(
      verifyControlAssertion({
        ...good,
        credential: { publicKey: "AAAA", kind: "passkey" },
      })
    ).toEqual({ ok: false, reason: "bad_signature" })
  })
})
