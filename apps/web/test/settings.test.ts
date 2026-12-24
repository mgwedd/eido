// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest"
import {
  aboutInfo,
  chainReason,
  chainSummary,
  folderCount,
  loadAuditChain,
  loadBackupStatus,
  loadPasskeys,
  loadPermissions,
  reasonLabel,
  shortFingerprint,
  isRevoked,
  revocable,
  TIER_LABELS,
} from "../lib/settings"
import {
  activePasskey,
  currentPasskey,
  deviceKey,
  backupFresh,
  chainBroken,
  chainOk,
  chainOneRow,
  permissions,
  revokedPasskey,
} from "./fixtures/settings"

const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }))

function stub(impl: typeof fetch) {
  const fn = vi.fn(impl)
  vi.stubGlobal("fetch", fn)
  return fn
}

const signal = () => new AbortController().signal

describe("loadSection", () => {
  test("reads each gate endpoint uncached and returns the validated value", async () => {
    const fn = stub((input) =>
      json(
        requestUrl(input).endsWith("/passkeys")
          ? { passkeys: [activePasskey] }
          : requestUrl(input).endsWith("/permissions")
            ? permissions
            : requestUrl(input).endsWith("/backup/status")
              ? backupFresh
              : chainOk
      )
    )
    expect(await loadPasskeys(signal())).toEqual({
      status: "ready",
      value: { passkeys: [activePasskey] },
    })
    expect(await loadPermissions(signal())).toEqual({
      status: "ready",
      value: permissions,
    })
    expect(await loadBackupStatus(signal())).toEqual({
      status: "ready",
      value: backupFresh,
    })
    expect(await loadAuditChain(signal())).toEqual({
      status: "ready",
      value: chainOk,
    })
    expect(fn.mock.calls.map((c) => c[0])).toEqual([
      "/api/gate/passkeys",
      "/api/gate/permissions",
      "/api/gate/backup/status",
      "/api/gate/audit/chain",
    ])
    for (const call of fn.mock.calls)
      expect(call[1]).toMatchObject({ cache: "no-store" })
  })

  test("401 is unauthenticated, other statuses and bad bodies are errors", async () => {
    stub(() => json({}, 401))
    expect(await loadPasskeys(signal())).toEqual({ status: "unauthenticated" })
    stub(() => json({}, 500))
    expect(await loadPasskeys(signal())).toEqual({ status: "error" })
    stub(() => json({ passkeys: "nope" }))
    expect(await loadPasskeys(signal())).toEqual({ status: "error" })
  })

  test("a network failure is offline and carries no data", async () => {
    stub(() => Promise.reject(new TypeError("network")))
    expect(await loadAuditChain(signal())).toEqual({ status: "offline" })
  })

  test("an aborted read or other throw is an error", async () => {
    const controller = new AbortController()
    stub(() => {
      controller.abort()
      return Promise.reject(new TypeError("aborted"))
    })
    expect(await loadAuditChain(controller.signal)).toEqual({ status: "error" })
    stub(() => Promise.reject(new Error("boom")))
    expect(await loadAuditChain(signal())).toEqual({ status: "error" })
  })

  test("never writes gate data to device storage", async () => {
    const set = vi.spyOn(Storage.prototype, "setItem")
    stub(() => json(chainOk))
    await loadAuditChain(signal())
    stub(() => json({ passkeys: [activePasskey] }))
    await loadPasskeys(signal())
    expect(set).not.toHaveBeenCalled()
    set.mockRestore()
  })
})

describe("labels", () => {
  test("passkey fingerprint and status", () => {
    expect(shortFingerprint(activePasskey.fingerprint)).toBe("aaaaaaaa")
    expect(isRevoked(activePasskey)).toBe(false)
    expect(isRevoked(revokedPasskey)).toBe(true)
  })
  test("a passkey is revocable only while another passkey remains", () => {
    const keys = [activePasskey, currentPasskey, revokedPasskey]
    expect(revocable(keys, activePasskey)).toBe(true)
    expect(revocable(keys, currentPasskey)).toBe(true)
    expect(revocable(keys, revokedPasskey)).toBe(false)
    // A device key cannot sign in to the web app, so it does not keep a passkey revocable.
    expect(revocable([activePasskey, deviceKey], activePasskey)).toBe(false)
    expect(revocable([activePasskey, revokedPasskey], activePasskey)).toBe(
      false
    )
  })
  test("a device key is revocable while any other key remains", () => {
    expect(revocable([activePasskey, deviceKey], deviceKey)).toBe(true)
    expect(revocable([deviceKey, revokedPasskey], deviceKey)).toBe(false)
  })
  test("tiers and reasons", () => {
    expect(TIER_LABELS.approval).toBe("Needs approval")
    expect(reasonLabel(undefined)).toBeNull()
    expect(reasonLabel("connector_disabled")).toBe("Its connector is off.")
    expect(reasonLabel("something_new")).toBe("something_new")
  })
  test("chain summary and reason", () => {
    expect(chainSummary(chainOk)).toBe("Complete, 42 steps")
    expect(chainSummary(chainOneRow)).toBe("Complete, 1 step")
    expect(chainSummary(chainBroken)).toBe("Broken at step 7")
    expect(chainReason(chainOk)).toBeNull()
    expect(chainReason(chainBroken)).toBe(
      "A row does not link to the one before it."
    )
    expect(
      chainReason({ ok: false, brokenAtSeq: 0, reason: "head_mismatch" })
    ).toBe("The stored head does not match the log.")
  })
})

describe("aboutInfo", () => {
  test("version with and without a build id", () => {
    expect(
      aboutInfo({
        NEXT_PUBLIC_APP_VERSION: "1.2.3",
        NEXT_PUBLIC_BUILD_ID: "abc123",
      })
    ).toEqual({ version: "1.2.3", buildId: "abc123" })
    expect(
      aboutInfo({ NEXT_PUBLIC_APP_VERSION: "1.2.3", NEXT_PUBLIC_BUILD_ID: "" })
    ).toEqual({ version: "1.2.3", buildId: null })
  })
  test("the commit the stack started wins over the one baked into a cached build", () => {
    const baked = {
      NEXT_PUBLIC_APP_VERSION: "1.2.3",
      NEXT_PUBLIC_BUILD_ID: "abc123",
    }
    expect(aboutInfo(baked, "0123456789abcdef0123")).toEqual({
      version: "1.2.3",
      buildId: "0123456789ab",
    })
    expect(aboutInfo(baked, "")?.buildId).toBe("abc123")
  })
  test("no version means no About section", () => {
    expect(aboutInfo({})).toBeNull()
  })
})

describe("folderCount", () => {
  test("names none, one and many folders", () => {
    expect(folderCount(0)).toBe("No allowed folders")
    expect(folderCount(1)).toBe("1 allowed folder")
    expect(folderCount(3)).toBe("3 allowed folders")
  })
})
