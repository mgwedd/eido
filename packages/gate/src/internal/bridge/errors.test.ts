import { describe, expect, it } from "vitest"
import {
  BridgeError,
  cannotOpen,
  certificateChanged,
  imapAnswer,
  imapError,
  smtpError,
} from "./errors"

const coded = (code: string) =>
  Object.assign(new Error("server text"), { code })

describe("imapError", () => {
  it("passes a BridgeError through", () => {
    const error = new BridgeError("not_found", "x")
    expect(imapError(error)).toBe(error)
  })

  it("maps a refused login to auth_failed", () => {
    const error = Object.assign(new Error("NO"), { authenticationFailed: true })
    expect(imapError(error)).toMatchObject({ code: "auth_failed" })
  })

  it.each(["ECONNREFUSED", "ETIMEDOUT", "NoConnection", "GREETING_TIMEOUT"])(
    "maps %s to handshake_failed",
    (code) => {
      expect(imapError(coded(code))).toMatchObject({ code: "handshake_failed" })
    }
  )

  it("maps a TLS failure to handshake_failed", () => {
    expect(
      imapError(Object.assign(new Error("tls"), { tlsFailed: true }))
    ).toMatchObject({
      code: "handshake_failed",
    })
  })

  it("maps anything else to bridge_error without the server's text", () => {
    const mapped = imapError(coded("EOTHER"))
    expect(mapped.code).toBe("bridge_error")
    expect(mapped.message).not.toContain("server text")
    expect(imapError("not an error")).toMatchObject({ code: "bridge_error" })
  })
})

describe("smtpError", () => {
  it("passes a BridgeError through", () => {
    const error = new BridgeError("unsupported", "x")
    expect(smtpError(error)).toBe(error)
  })

  it.each(["EAUTH", "ENOAUTH"])("maps %s to auth_failed", (code) => {
    expect(smtpError(coded(code))).toMatchObject({ code: "auth_failed" })
  })

  it.each(["ECONNECTION", "ESOCKET", "ETLS", "ECONNREFUSED"])(
    "maps %s to handshake_failed",
    (code) => {
      expect(smtpError(coded(code))).toMatchObject({ code: "handshake_failed" })
    }
  )

  it("maps anything else to bridge_error without the server's text", () => {
    const mapped = smtpError(coded("EENVELOPE"))
    expect(mapped.code).toBe("bridge_error")
    expect(mapped.message).not.toContain("server text")
    expect(smtpError(null)).toMatchObject({ code: "bridge_error" })
  })
})

describe("certificateChanged", () => {
  it.each([
    ["ERR_BRIDGE_CERT_MISMATCH", true],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", true],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", true],
    ["ECONNREFUSED", false],
    ["ETIMEDOUT", false],
  ])("reads %s as %s", (code, changed) => {
    expect(certificateChanged(coded(code))).toBe(changed)
  })

  it("reads a failure with no code as no change", () => {
    expect(certificateChanged(new Error("x"))).toBe(false)
    expect(certificateChanged(undefined)).toBe(false)
  })
})

describe("what a NO says", () => {
  const no = (responseText?: string) =>
    Object.assign(new Error("Command failed"), {
      responseStatus: "NO",
      responseText,
    })

  // The texts Bridge 3.27 builds: its own words, or Proton's answer behind its own.
  it.each([
    ["no such mailbox", "refused", true],
    ["a mailbox with that name already exists", "refused", true],
    ["a label cannot have children: operation not allowed", "refused", true],
    [
      "labeling messages: failed to label messages: Gone (Code=2501, Status=0)",
      "refused",
      true,
    ],
    [
      "422 POST https://api.example.invalid/labels: Limit reached (Code=2011, Status=422)",
      "refused",
      true,
    ],
    ["429 PUT x: Slow down (Code=85131, Status=429)", "passing", false],
    ["401 PUT x: Signed out (Code=401, Status=401)", "passing", false],
    ["503 PUT x: Offline (Code=0, Status=503)", "passing", false],
    ["422 PUT x: Are you human (Code=9001, Status=422)", "passing", true],
    [
      "labeling messages: network error while communicating with API: dial tcp",
      "passing",
      false,
    ],
    ["received no response from API: EOF", "passing", false],
    ["context deadline exceeded", "passing", false],
    ["failed to build message", "passing", true],
    [undefined, "passing", true],
  ] as const)("%j", (text, answer, unopened) => {
    expect(imapAnswer(no(text))).toBe(answer)
    expect(cannotOpen(no(text))).toBe(unopened)
  })

  it("takes a BAD for a refusal and a broken connection for no answer", () => {
    expect(imapAnswer({ responseStatus: "BAD" })).toBe("refused")
    expect(imapAnswer(coded("NoConnection"))).toBeUndefined()
    expect(cannotOpen(coded("NoConnection"))).toBe(false)
  })
})
