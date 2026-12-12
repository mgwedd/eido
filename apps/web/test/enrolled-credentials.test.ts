// @vitest-environment happy-dom
import type * as EnrolledCredentials from "@/lib/auth/enrolled-credentials"
import { afterEach, describe, expect, it, vi } from "vitest"

const { enrolledCredentials } = await vi.importActual<
  typeof EnrolledCredentials
>("@/lib/auth/enrolled-credentials")

const STATUS = { enrolled: true, revoked: false, sessionExpiresAt: null }

function stubGate(response: () => Response | Promise<Response>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response())
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("enrolledCredentials", () => {
  it("turns the gate's credential ids into descriptors", async () => {
    stubGate(() =>
      Response.json({ ...STATUS, allowCredentials: ["AQID", "BAUG"] })
    )
    const found = await enrolledCredentials()
    expect(
      found?.map((c) => [c.type, [...new Uint8Array(c.id as ArrayBuffer)]])
    ).toEqual([
      ["public-key", [1, 2, 3]],
      ["public-key", [4, 5, 6]],
    ])
  })

  it.each([
    ["names none", () => Response.json(STATUS)],
    ["answers an error", () => new Response("{}", { status: 500 })],
    ["answers something unreadable", () => Response.json({ nope: true })],
  ])("is undefined when the gate %s", async (_name, reply) => {
    stubGate(reply)
    expect(await enrolledCredentials()).toBeUndefined()
  })

  it("is undefined when the gate cannot be reached", async () => {
    stubGate(() => Promise.reject(new Error("offline")))
    expect(await enrolledCredentials()).toBeUndefined()
  })
})
