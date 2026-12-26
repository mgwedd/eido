// The owner's device in the update's tests: a real P-256 key that signs a control change the way a
// passkey does (packages/schemas/vectors holds the shared layout of the challenge).
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto"

import type { StackUpdateStart } from "@eido/schemas"

import { UPDATE_TARGET } from "./offer.ts"

export const RP_ID = "node.example.ts.net"
export const ORIGIN = `https://${RP_ID}:8443`
export const CREDENTIAL_ID = "b3duZXItcGFzc2tleQ"

const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest()

export type Device = { privateKey: KeyObject; publicKey: string }

export function createDevice(): Device {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
  }
}

export function signUpdate(
  device: Device,
  payload: string,
  change: {
    /** What the device was really shown, when it is not `payload`. */
    signed?: string
    origin?: string
    rpId?: string
    type?: string
    flags?: number
    target?: string
  } = {}
): StackUpdateStart {
  const approvalId = randomUUID()
  const nonce = Buffer.alloc(32, 7).toString("base64url")
  const hash = sha256(change.signed ?? payload).toString("hex")
  const challenge = sha256(
    JSON.stringify([
      "eido.control.v1",
      "policy.set",
      change.target ?? UPDATE_TARGET,
      approvalId,
      hash,
      nonce,
    ])
  ).toString("base64url")
  const client = Buffer.from(
    JSON.stringify({
      type: change.type ?? "webauthn.get",
      challenge,
      origin: change.origin ?? ORIGIN,
      crossOrigin: false,
    })
  )
  const authenticator = Buffer.concat([
    sha256(change.rpId ?? RP_ID),
    // Present and verified.
    Buffer.from([change.flags ?? 0x05]),
    Buffer.from([0, 0, 0, 1]),
  ])
  return {
    payload,
    approvalId,
    nonce,
    assertion: {
      credentialId: CREDENTIAL_ID,
      authenticatorData: authenticator.toString("base64url"),
      clientDataJSON: client.toString("base64url"),
      signature: sign(
        "sha256",
        Buffer.concat([authenticator, sha256(client)]),
        {
          key: device.privateKey,
          dsaEncoding: "der",
        }
      ).toString("base64url"),
    },
  }
}
