// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- stubs of promise-returning browser APIs */
import { afterEach, describe, expect, it, vi } from "vitest"

import { getEnrolledPasskey } from "@/lib/auth/passkey-get"
import { ENROLLED_ID } from "./enrolled-credentials-stub"

function stubGet(): ReturnType<typeof vi.fn> {
  const get = vi.fn(async () => null)
  vi.stubGlobal("navigator", { credentials: { get } })
  return get
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("getEnrolledPasskey", () => {
  const challenge = new Uint8Array([9]).buffer

  it("asks the browser for the enrolled passkeys only", async () => {
    const get = stubGet()
    await getEnrolledPasskey({
      publicKey: { challenge, userVerification: "required" },
    })
    const options = get.mock.calls[0]?.[0] as CredentialRequestOptions
    expect(options.publicKey?.userVerification).toBe("required")
    expect(
      options.publicKey?.allowCredentials?.map((c) => [
        ...new Uint8Array(c.id as ArrayBuffer),
      ])
    ).toEqual([[...ENROLLED_ID]])
  })

  it("keeps a list the caller already named", async () => {
    const get = stubGet()
    const allowCredentials: PublicKeyCredentialDescriptor[] = [
      { type: "public-key", id: new Uint8Array([7]).buffer },
    ]
    await getEnrolledPasskey({ publicKey: { challenge, allowCredentials } })
    const options = get.mock.calls[0]?.[0] as CredentialRequestOptions
    expect(options.publicKey?.allowCredentials).toBe(allowCredentials)
  })
})
