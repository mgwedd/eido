import { describe, expect, it } from "vitest"
import { MessagesReaderError } from "../messages/reader-client"
import { messagesReaderState } from "./connector-pinning"

const BUILD = "d".repeat(64)

describe("messagesReaderState (#1248)", () => {
  it("is not_configured when the gate has no reader socket", async () => {
    expect(await messagesReaderState(undefined)).toBe("not_configured")
  })

  it("is ready when the reader opens chat.db", async () => {
    const reader = {
      status: () =>
        Promise.resolve({ buildSha256: BUILD, fullDiskAccess: true }),
    }
    expect(await messagesReaderState(reader)).toBe("ready")
  })

  it("is no_full_disk_access when the reader answers without access", async () => {
    const reader = {
      status: () =>
        Promise.resolve({ buildSha256: BUILD, fullDiskAccess: false }),
    }
    expect(await messagesReaderState(reader)).toBe("no_full_disk_access")
  })

  it("is no_full_disk_access when the reader refuses for that reason", async () => {
    const reader = {
      status: () =>
        Promise.reject(
          new MessagesReaderError("no_full_disk_access", "no access")
        ),
    }
    expect(await messagesReaderState(reader)).toBe("no_full_disk_access")
  })

  it("is unreachable when the socket is not there", async () => {
    const reader = {
      status: () =>
        Promise.reject(new MessagesReaderError("unavailable", "no socket")),
    }
    expect(await messagesReaderState(reader)).toBe("unreachable")
  })

  it("is unreachable when the reader does not answer in time", async () => {
    const reader = { status: () => new Promise<never>(() => undefined) }
    expect(await messagesReaderState(reader, 5)).toBe("unreachable")
  })
})
