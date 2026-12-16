import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { answeringBridge } from "../session-bridge/fake-session-bridge.test-support"
import { createAppleRunner } from "./runner"

// The gate never starts the Helper (#1263): it checks the pinned binary on disk, then talks to
// the Helper's own agent over a socket. These tests cover the on-disk checks; a refused binary
// never reaches the bridge, and an accepted one does.

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

/** A private executable file in a new private directory. Its bytes are never run. */
function executable(): string {
  const dir = mkdtempSync(join(tmpdir(), "eido-apple-runner-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "helper")
  writeFileSync(path, `synthetic helper ${dir}\n`, { mode: 0o700 })
  return path
}
function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}
/** The runner config for `path`, pinned to the file's current bytes (any pin when it is missing). */
function pinned(path: string): { path: string; sha256: string } {
  return {
    path,
    sha256: existsSync(path) ? digest(path) : "0".repeat(64),
  }
}
const ANSWER = { ok: true, result: { calendars: [] } }
/** A bridge that answers `answer` and reports `build` (the pin's hash by default) for `status`. */
function bridgeFor(pin: { sha256: string }, answer: unknown = ANSWER) {
  return answeringBridge(answer, pin.sha256)
}
async function run(
  pin: { path: string; sha256: string },
  bridge = bridgeFor(pin)
): Promise<{ outcome: unknown; requests: unknown[] }> {
  const outcome = await createAppleRunner(pin, { platform: "darwin", bridge })(
    request
  ).catch((e: unknown) => e)
  return { outcome, requests: bridge.requests }
}
const request = { operation: "list_calendars", args: {} } as const
const nativeTest = process.platform === "win32" ? test.skip : test

describe("Apple Helper runner, on-disk pin", () => {
  test("fails closed without configuration, without a bridge, or off macOS", async () => {
    const bridge = answeringBridge(ANSWER, "0".repeat(64))
    await expect(
      createAppleRunner(undefined, { platform: "darwin", bridge })(request)
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(pinned("/tmp/helper"), { platform: "linux", bridge })(
        request
      )
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      createAppleRunner(pinned("relative"), { platform: "darwin", bridge })(
        request
      )
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(bridge.requests).toEqual([])
  })

  nativeTest(
    "without a bridge an accepted binary is still unavailable",
    async () => {
      await expect(
        createAppleRunner(pinned(executable()), { platform: "darwin" })(request)
      ).rejects.toMatchObject({ code: "unavailable" })
    }
  )

  nativeTest("only accepts a gate-owned executable regular file", async () => {
    const path = executable()
    for (const mode of [0o720, 0o600, 0o4700]) {
      chmodSync(path, mode)
      const { outcome, requests } = await run(pinned(path))
      expect(outcome, mode.toString(8)).toMatchObject({ code: "unavailable" })
      expect(requests).toEqual([])
    }
    chmodSync(path, 0o700)
    symlinkSync(path, `${path}-link`)
    for (const target of [`${path}-link`, `${path}-missing`]) {
      const { outcome, requests } = await run(pinned(target))
      expect(outcome, target).toMatchObject({ code: "unavailable" })
      expect(requests).toEqual([])
    }
    await expect(run(pinned(path))).resolves.toMatchObject({
      outcome: { calendars: [] },
    })
  })

  nativeTest(
    "refuses a writable ancestor of an otherwise private executable",
    async () => {
      const directory = dirname(executable())
      const nested = join(directory, "private")
      mkdirSync(nested, { mode: 0o700 })
      const path = join(nested, "helper")
      writeFileSync(path, "synthetic nested helper\n", { mode: 0o700 })
      chmodSync(directory, 0o777)
      const refused = await run(pinned(path))
      expect(refused.outcome).toMatchObject({ code: "unavailable" })
      expect(refused.requests).toEqual([])
      chmodSync(directory, 0o700)
      const accepted = await run(pinned(path))
      expect(accepted.outcome).toEqual({ calendars: [] })
      expect(accepted.requests).toEqual([
        { op: "status" },
        { op: "eventkit", request },
      ])
    }
  )

  nativeTest(
    "resolves a directory alias to a protected executable and permits a trusted sticky ancestor",
    async () => {
      const directory = dirname(executable())
      const sticky = join(directory, "sticky")
      const target = join(sticky, "private")
      mkdirSync(sticky, { mode: 0o700 })
      mkdirSync(target, { mode: 0o700 })
      writeFileSync(join(target, "helper"), "synthetic aliased helper\n", {
        mode: 0o700,
      })
      chmodSync(sticky, 0o1777)
      symlinkSync(target, join(directory, "release"))
      const { outcome } = await run(
        pinned(join(directory, "release", "helper"))
      )
      expect(outcome).toEqual({ calendars: [] })
    }
  )

  nativeTest(
    "refuses a protected target selected through an alias in a writable directory",
    async () => {
      const directory = dirname(executable())
      const unsafe = join(directory, "unsafe")
      mkdirSync(unsafe, { mode: 0o700 })
      symlinkSync(directory, join(unsafe, "release"))
      chmodSync(unsafe, 0o777)
      const { outcome, requests } = await run(
        pinned(join(unsafe, "release", "helper"))
      )
      expect(outcome).toMatchObject({ code: "unavailable" })
      expect(requests).toEqual([])
    }
  )

  nativeTest("validates the request before anything is sent", async () => {
    const pin = pinned(executable())
    const bridge = bridgeFor(pin)
    await expect(
      createAppleRunner(pin, { platform: "darwin", bridge })({
        operation: "list_events",
        args: { calendarId: "", start: "bad", end: "bad" },
      })
    ).rejects.toMatchObject({ code: "invalid_request" })
    expect(bridge.requests).toEqual([])
  })

  nativeTest.each([
    "invalid_request",
    "permission_denied",
    "not_found",
    "read_only",
    "unsupported_event",
    "event_changed",
    "unavailable",
  ])("a Helper answer of %s passes through as that code", async (code) => {
    const pin = pinned(executable())
    const { outcome } = await run(pin, bridgeFor(pin, { ok: false, code }))
    // invalid_request from the agent is the bridge's own protocol refusal, never the caller's 400.
    const expected = code === "invalid_request" ? "unavailable" : code
    expect(outcome).toMatchObject({
      code: expected,
      message: `Apple Helper refused: ${expected}`,
    })
  })

  nativeTest(
    "an answer outside the schema is unavailable and carries none of its content",
    async () => {
      const pin = pinned(executable())
      const { outcome } = await run(
        pin,
        bridgeFor(pin, { ok: true, result: { unexpected: "private content" } })
      )
      expect(outcome).toMatchObject({
        code: "unavailable",
        message: "Apple Helper refused: unavailable",
      })
    }
  )

  nativeTest(
    "refuses a Helper whose SHA-256 differs from the pin before anything is sent",
    async () => {
      const path = executable()
      const pin = pinned(path)
      // Same owner, mode and location; only the bytes changed after pinning.
      writeFileSync(path, `${readFileSync(path, "utf8")}# rebuilt\n`, {
        mode: 0o700,
      })
      const refused = await run(pin, bridgeFor(pinned(path)))
      expect(refused.outcome).toMatchObject({ code: "unavailable" })
      expect(refused.requests).toEqual([])
      const accepted = await run(pinned(path))
      expect(accepted.outcome).toEqual({ calendars: [] })
    }
  )
})
