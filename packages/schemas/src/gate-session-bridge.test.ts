import { describe, expect, it } from "vitest"
import {
  validateGateSessionBridgeRequest,
  validateGateSessionBridgeResponse,
} from "./index"

describe("the session bridge's stdout answer (#826)", () => {
  it("accepts a stdout answer and each code apps/helper/README.md lists", () => {
    expect(
      validateGateSessionBridgeResponse({
        ok: true,
        result: { stdoutBase64: "aGk=" },
      })
    ).toEqual({
      ok: true,
      value: { ok: true, result: { stdoutBase64: "aGk=" } },
    })
    for (const code of [
      "invalid_request",
      "unknown_op",
      "unknown_script",
      "frame_too_large",
      "automation_denied",
      "root_not_approved",
      "timeout",
      "unavailable",
    ])
      expect(validateGateSessionBridgeResponse({ ok: false, code }).ok).toBe(
        true
      )
  })

  it.each([
    ["an unknown code", { ok: false, code: "teapot" }],
    [
      "extra result fields",
      { ok: true, result: { stdoutBase64: "", stderr: "x" } },
    ],
    ["a missing result", { ok: true }],
    [
      "a success flag that is not boolean",
      { ok: "true", result: { stdoutBase64: "" } },
    ],
    ["a failure without a code", { ok: false }],
  ])("refuses %s", (_name, value) => {
    expect(validateGateSessionBridgeResponse(value).ok).toBe(false)
  })
})

describe("the session bridge's status answer (#964)", () => {
  it("accepts a lower-case SHA-256 build hash", () => {
    expect(
      validateGateSessionBridgeResponse({
        ok: true,
        result: { buildSha256: "ab".repeat(32) },
      })
    ).toEqual({
      ok: true,
      value: { ok: true, result: { buildSha256: "ab".repeat(32) } },
    })
  })

  it.each([
    ["a short hash", { buildSha256: "ab".repeat(31) }],
    ["an upper-case hash", { buildSha256: "AB".repeat(32) }],
    ["a hash with a prefix", { buildSha256: `sha256:${"ab".repeat(32)}` }],
    [
      "a hash beside stdout",
      { buildSha256: "ab".repeat(32), stdoutBase64: "" },
    ],
    ["a hash that is not a string", { buildSha256: 7 }],
  ])("refuses %s", (_name, result) => {
    expect(validateGateSessionBridgeResponse({ ok: true, result }).ok).toBe(
      false
    )
  })

  it("accepts a status request and refuses one with fields", () => {
    expect(validateGateSessionBridgeRequest({ op: "status" }).ok).toBe(true)
    expect(
      validateGateSessionBridgeRequest({ op: "status", sha256: SHA }).ok
    ).toBe(false)
  })
})

const SHA = "a".repeat(64)
const EVENTKIT_WRITE = {
  operation: "complete_reminder",
  args: { id: "reminder-1" },
}

describe("the session bridge's request, with its idempotency key (#911)", () => {
  it.each([
    [
      "an eventkit write with a key",
      { op: "eventkit", request: EVENTKIT_WRITE, idempotencyKey: "intent-1" },
    ],
    [
      "an eventkit request without a key",
      { op: "eventkit", request: EVENTKIT_WRITE },
    ],
    [
      "a things write with an undo key",
      {
        op: "things",
        script: "add-todo",
        sha256: SHA,
        argv: ["Buy milk"],
        idempotencyKey: "intent-1:undo",
      },
    ],
    [
      "a file request with the pinned helper hash",
      {
        op: "file",
        request: { op: "identify", path: "notes/a.txt" },
        sha256: SHA,
      },
    ],
  ])("accepts %s", (_name, value) => {
    expect(validateGateSessionBridgeRequest(value).ok).toBe(true)
  })

  it.each([
    [
      "an empty key",
      { op: "eventkit", request: EVENTKIT_WRITE, idempotencyKey: "" },
    ],
    [
      "a 257-character key",
      {
        op: "eventkit",
        request: EVENTKIT_WRITE,
        idempotencyKey: "k".repeat(257),
      },
    ],
    [
      "a key with a space",
      { op: "eventkit", request: EVENTKIT_WRITE, idempotencyKey: "a b" },
    ],
    [
      "a key with a non-ASCII character",
      { op: "eventkit", request: EVENTKIT_WRITE, idempotencyKey: "caf\u00e9" },
    ],
    [
      "a key on a file op",
      {
        op: "file",
        request: { op: "identify", path: "notes/a.txt" },
        idempotencyKey: "intent-1",
      },
    ],
    [
      "a key inside the eventkit request body",
      {
        op: "eventkit",
        request: { ...EVENTKIT_WRITE, idempotencyKey: "intent-1" },
      },
    ],
    ["an unknown op", { op: "shell", argv: [] }],
  ])("refuses %s", (_name, value) => {
    expect(validateGateSessionBridgeRequest(value).ok).toBe(false)
  })

  it("accepts a key of exactly 256 characters", () => {
    expect(
      validateGateSessionBridgeRequest({
        op: "eventkit",
        request: EVENTKIT_WRITE,
        idempotencyKey: "k".repeat(256),
      }).ok
    ).toBe(true)
  })
})
