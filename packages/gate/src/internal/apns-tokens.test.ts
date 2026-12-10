import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import {
  apnsTokens,
  isLiveDevice,
  registerApnsToken,
  removeApnsToken,
  removeApnsTokensOfDevice,
} from "./apns-tokens"
import { verifyChain } from "./audit"
import { setup, auditRows, loggedText } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

function db(): DatabaseSync {
  current = setup()
  return current.db
}

function credential(
  control: DatabaseSync,
  id: string,
  kind: "device" | "passkey" = "device"
): void {
  control
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'k', 0, ?, NULL, ?)"
    )
    .run(id, new Date().toISOString(), kind)
}

const A = "a1".repeat(32)
const B = "b2".repeat(32)
const C = "c3".repeat(32)

const apnsActions = (control: DatabaseSync) =>
  auditRows(control)
    .map((row) => row.action)
    .filter((action) => action.startsWith("push.apns_"))

describe("registerApnsToken", () => {
  it("stores the token of a device and audits the registration without the token", () => {
    const control = db()
    credential(control, "dev-1")
    const id = registerApnsToken(control, "dev-1", A)
    expect(apnsTokens(control)).toEqual([
      { id, credentialId: "dev-1", token: A },
    ])
    expect(apnsActions(control)).toEqual(["push.apns_registered"])
    expect(loggedText(control)).not.toContain(A)
    expect(verifyChain(control).ok).toBe(true)
  })

  it("keeps the same token registered twice as one, with one audit entry", () => {
    const control = db()
    credential(control, "dev-1")
    const first = registerApnsToken(control, "dev-1", A)
    expect(registerApnsToken(control, "dev-1", A)).toBe(first)
    expect(apnsTokens(control)).toHaveLength(1)
    expect(apnsActions(control)).toEqual(["push.apns_registered"])
  })

  it("replaces a device's token with its new one and audits the removal of the old", () => {
    const control = db()
    credential(control, "dev-1")
    credential(control, "dev-2")
    registerApnsToken(control, "dev-1", A)
    registerApnsToken(control, "dev-2", C)
    registerApnsToken(control, "dev-1", B)
    expect(
      apnsTokens(control)
        .map((t) => [t.credentialId, t.token])
        .sort()
    ).toEqual([
      ["dev-1", B],
      ["dev-2", C],
    ])
    expect(apnsActions(control)).toEqual([
      "push.apns_registered",
      "push.apns_registered",
      "push.apns_removed",
      "push.apns_registered",
    ])
  })
})

describe("apnsTokens", () => {
  it("leaves out the tokens of a revoked device and of a removed token", () => {
    const control = db()
    for (const id of ["dev-1", "dev-2", "dev-3"]) credential(control, id)
    registerApnsToken(control, "dev-1", A)
    const removed = registerApnsToken(control, "dev-2", B)
    registerApnsToken(control, "dev-3", C)
    control
      .prepare(
        "UPDATE credentials SET revoked_at = 't' WHERE credential_id = 'dev-1'"
      )
      .run()
    removeApnsToken(control, removed, "apns_gone")
    expect(apnsTokens(control).map((t) => t.token)).toEqual([C])
  })
})

describe("removeApnsToken", () => {
  it("audits one removal as the system and ignores a token already removed", () => {
    const control = db()
    credential(control, "dev-1")
    const id = registerApnsToken(control, "dev-1", A)
    removeApnsToken(control, id, "bad_device_token")
    removeApnsToken(control, id, "bad_device_token")
    expect(apnsTokens(control)).toEqual([])
    const removals = auditRows(control).filter(
      (row) => row.action === "push.apns_removed"
    )
    expect(removals.map((row) => [row.actor, row.target])).toEqual([
      ["system", id],
    ])
  })
})

describe("removeApnsTokensOfDevice", () => {
  it("removes every live token of the device and none of another", () => {
    const control = db()
    credential(control, "dev-1")
    credential(control, "dev-2")
    registerApnsToken(control, "dev-1", A)
    registerApnsToken(control, "dev-2", B)
    removeApnsTokensOfDevice(control, "dev-1")
    expect(apnsTokens(control).map((t) => t.token)).toEqual([B])
    expect(apnsActions(control).at(-1)).toBe("push.apns_removed")
  })
})

describe("isLiveDevice", () => {
  it("is true only for an unrevoked credential of kind device", () => {
    const control = db()
    credential(control, "dev-1")
    credential(control, "dev-2")
    credential(control, "pk-1", "passkey")
    control
      .prepare(
        "UPDATE credentials SET revoked_at = 't' WHERE credential_id = 'dev-2'"
      )
      .run()
    expect(
      ["dev-1", "dev-2", "pk-1", "nobody"].map((id) =>
        isLiveDevice(control, id)
      )
    ).toEqual([true, false, false, false])
  })
})
