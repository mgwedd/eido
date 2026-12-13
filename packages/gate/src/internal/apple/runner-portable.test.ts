import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import type { Stats } from "node:fs"
import type * as FileSystem from "node:fs"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { SessionBridge } from "../session-bridge/client"
import { APPLE_MAX_BYTES, createAppleRunner } from "./runner"

// The pinned binary's on-disk checks, with the file system mocked so every row runs on any
// platform. The gate never starts the Helper (#1263); a call that passes the checks goes to the
// Helper's agent over `bridge`, and a refused one never reaches it.

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof FileSystem>()),
  lstatSync: vi.fn(),
  readFileSync: vi.fn(),
  realpathSync: vi.fn(),
  statSync: vi.fn(),
}))

const actualFs = await vi.importActual<typeof FileSystem>("node:fs")
const UID = 501
const canonical = "/gate/private/helper"
// SHA-256 of the bytes readFileSync returns below, computed with `shasum -a 256`.
const PIN = "3e285f58ed5340f25b63d1d2328d802c3e32fdd0ff0660a097eb3601ae83620e"
const pinned = (path: string) => ({ path, sha256: PIN })
const request = { operation: "list_calendars", args: {} } as const
const originalGetuid = Object.getOwnPropertyDescriptor(process, "getuid")
let call: ReturnType<typeof vi.fn<SessionBridge["call"]>>
let options: { platform: "darwin"; bridge: SessionBridge }

function metadata(mode: number, uid = UID): Stats {
  const result = actualFs.lstatSync(import.meta.filename)
  result.mode = mode
  result.uid = uid
  return result
}
function safeEntry(path: Parameters<typeof lstatSync>[0]): Stats {
  return String(path).endsWith("/helper")
    ? metadata(0o100700)
    : metadata(0o040700)
}
beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(process, "getuid", {
    configurable: true,
    writable: true,
    value: () => UID,
  })
  vi.mocked(lstatSync).mockImplementation(safeEntry)
  vi.mocked(statSync).mockImplementation(safeEntry)
  vi.mocked(realpathSync).mockReturnValue(canonical)
  vi.mocked(readFileSync).mockReturnValue(Buffer.from("synthetic helper bytes"))
  // The agent from the pinned build, answering every EventKit call with an empty calendar list.
  call = vi.fn<SessionBridge["call"]>((sent) =>
    Promise.resolve(
      sent.op === "status"
        ? { ok: true, result: { buildSha256: PIN } }
        : { ok: true, result: { calendars: [] } }
    )
  )
  options = { platform: "darwin", bridge: { call } }
})
afterEach(() => {
  if (originalGetuid === undefined) Reflect.deleteProperty(process, "getuid")
  else Object.defineProperty(process, "getuid", originalGetuid)
})
function run() {
  return createAppleRunner(pinned(canonical), options)(request)
}

describe("portable EventKit Helper filesystem boundary", () => {
  test("hashes the canonical executable and sends the checked request to the agent", async () => {
    await expect(
      createAppleRunner(pinned("/gate/build/release/helper"), options)(request)
    ).resolves.toEqual({ calendars: [] })
    expect(readFileSync).toHaveBeenCalledWith(canonical)
    expect(call.mock.calls.map(([sent]) => sent)).toEqual([
      { op: "status" },
      { op: "eventkit", request },
    ])
    expect(call).toHaveBeenLastCalledWith(
      { op: "eventkit", request },
      expect.objectContaining({ maxResponseBytes: APPLE_MAX_BYTES })
    )
  })
  test.each([
    ["non-file", 0o040700, UID],
    ["symlink", 0o120777, UID],
    ["not executable", 0o100600, UID],
    ["group writable", 0o100720, UID],
    ["world writable", 0o100702, UID],
    ["foreign owner", 0o100700, 502],
  ])(
    "refuses %s executable metadata before calling the agent",
    async (_name, mode, uid) => {
      vi.mocked(lstatSync).mockReturnValue(metadata(Number(mode), Number(uid)))
      await expect(run()).rejects.toMatchObject({ code: "unavailable" })
      expect(call).not.toHaveBeenCalled()
    }
  )
  // Only the Helper file gets the metadata, so each row fails on the file check itself and not on
  // an ancestor that the mock would otherwise also turn into a non-directory.
  test.each([
    ["root-owned group writable", 0o100775, 0],
    ["root-owned world writable", 0o100757, 0],
    ["root-owned not executable", 0o100644, 0],
    ["root-owned setuid", 0o104755, 0],
    ["root-owned setgid", 0o102755, 0],
    ["gate-owned setuid", 0o104755, UID],
  ])(
    "refuses a %s Helper file under safe ancestors",
    async (_name, mode, uid) => {
      vi.mocked(lstatSync).mockImplementation((path) =>
        String(path).endsWith("/helper")
          ? metadata(Number(mode), Number(uid))
          : safeEntry(path)
      )
      await expect(run()).rejects.toMatchObject({ code: "unavailable" })
      expect(call).not.toHaveBeenCalled()
    }
  )
  test.each([
    ["owned by the gate user", UID],
    ["owned by root, as under the plane split", 0],
  ])("accepts a pinned Helper %s", async (_name, uid) => {
    vi.mocked(lstatSync).mockImplementation((path) =>
      String(path).endsWith("/helper")
        ? metadata(0o100755, uid)
        : safeEntry(path)
    )
    await expect(run()).resolves.toEqual({ calendars: [] })
  })
  test("still refuses a root-owned Helper whose bytes miss the pin", async () => {
    vi.mocked(lstatSync).mockImplementation((path) =>
      String(path).endsWith("/helper") ? metadata(0o100755, 0) : safeEntry(path)
    )
    vi.mocked(readFileSync).mockReturnValue(Buffer.from("swapped bytes"))
    await expect(run()).rejects.toMatchObject({ code: "unavailable" })
    expect(call).not.toHaveBeenCalled()
  })
  test("refuses a binary it cannot read before calling the agent", async () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error("private read error")
    })
    await expect(run()).rejects.toMatchObject({
      code: "unavailable",
      message: "Apple Helper refused: unavailable",
    })
    expect(call).not.toHaveBeenCalled()
  })
  test("requires an OS identity and never leaks failed filesystem inspection details", async () => {
    Object.defineProperty(process, "getuid", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    await expect(run()).rejects.toMatchObject({ code: "unavailable" })
    Object.defineProperty(process, "getuid", {
      configurable: true,
      writable: true,
      value: () => UID,
    })
    vi.mocked(realpathSync).mockImplementation(() => {
      throw new Error("private executable location")
    })
    await expect(run()).rejects.toMatchObject({
      message: "Apple Helper refused: unavailable",
    })
    expect(call).not.toHaveBeenCalled()
  })
  test.each([
    ["non-directory", 0o100700, UID],
    ["foreign owner", 0o040700, 502],
    ["group writable", 0o040770, UID],
    ["world writable", 0o040777, UID],
    ["foreign sticky owner", 0o041777, 502],
  ])(
    "refuses %s ancestors in both configured and canonical paths",
    async (_name, mode, uid) => {
      const unsafe = metadata(Number(mode), Number(uid))
      vi.mocked(statSync).mockImplementation((path) =>
        String(path) === "/gate/private" ? unsafe : safeEntry(path)
      )
      await expect(run()).rejects.toMatchObject({ code: "unavailable" })
      vi.mocked(statSync).mockImplementation(safeEntry)
      vi.mocked(lstatSync).mockImplementation((path) =>
        String(path) === "/gate/private" ? unsafe : safeEntry(path)
      )
      await expect(run()).rejects.toMatchObject({ code: "unavailable" })
      expect(call).not.toHaveBeenCalled()
    }
  )
  test.each([0, UID])(
    "permits protected children beneath a sticky ancestor owned by %s",
    async (uid) => {
      const entry = (path: Parameters<typeof lstatSync>[0]) =>
        String(path) === "/gate" ? metadata(0o041777, uid) : safeEntry(path)
      vi.mocked(statSync).mockImplementation(entry)
      vi.mocked(lstatSync).mockImplementation(entry)
      await expect(run()).resolves.toEqual({ calendars: [] })
    }
  )
  test("refuses unsupported configuration and malformed requests before file access", async () => {
    await expect(
      createAppleRunner(undefined, options)(request)
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(pinned(canonical), { ...options, platform: "win32" })(
        request
      )
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(pinned("relative"), options)(request)
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(
        { path: canonical, sha256: PIN.toUpperCase() },
        options
      )(request)
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(
        pinned(canonical),
        options
      )({
        operation: "list_events",
        args: { calendarId: "", start: "bad", end: "bad" },
      })
    ).rejects.toMatchObject({ code: "invalid_request" })
    expect(lstatSync).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })
  test("rechecks the resolved executable rather than trusting an earlier file inspection", async () => {
    vi.mocked(lstatSync)
      .mockImplementationOnce(safeEntry)
      .mockReturnValueOnce(metadata(0o120777))
    await expect(run()).rejects.toMatchObject({ code: "unavailable" })
    expect(call).not.toHaveBeenCalled()
  })
  test("refuses an untrusted lexical alias even when its followed directory is trusted", async () => {
    vi.mocked(lstatSync).mockImplementation((path) =>
      String(path) === "/gate/private"
        ? metadata(0o120777, 502)
        : safeEntry(path)
    )
    vi.mocked(statSync).mockImplementation((path) =>
      String(path) === "/gate" ? metadata(0o041777, 0) : safeEntry(path)
    )
    await expect(run()).rejects.toMatchObject({ code: "unavailable" })
    expect(call).not.toHaveBeenCalled()
  })
  test.each([0, UID])(
    "permits a lexical alias owned by trusted principal %s",
    async (uid) => {
      vi.mocked(lstatSync).mockImplementation((path) =>
        String(path) === "/gate/build/release"
          ? metadata(0o120777, uid)
          : safeEntry(path)
      )
      await expect(
        createAppleRunner(
          pinned("/gate/build/release/helper"),
          options
        )(request)
      ).resolves.toEqual({ calendars: [] })
    }
  )
})
