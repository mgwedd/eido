import type * as ChildProcess from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { validateGateSessionBridgeRequest } from "@eido/schemas"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
  createSessionBridge,
  outcomeUnknown,
  sentNothing,
} from "../session-bridge/client"
import type { SessionBridge } from "../session-bridge/client"
import {
  TEST_OWNER_UID,
  answeringBridge,
  socketDir,
  startFakeSessionBridge,
  statusAnswer,
} from "../session-bridge/fake-session-bridge.test-support"
import type { FakeAnswer } from "../session-bridge/fake-session-bridge.test-support"
import {
  APPLE_MAX_BYTES,
  APPLE_MAX_CONCURRENT,
  createAppleRunner,
} from "./runner"

// spawn keeps its real behaviour, so the direct runner still launches the synthetic Helper,
// but every call is recorded to prove the bridge path never spawns.
const spawned = vi.hoisted(() => ({ calls: 0 }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      spawned.calls += 1
      return actual.spawn(...args)
    },
  }
})
beforeEach(() => {
  spawned.calls = 0
})

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// A synthetic Helper that prints one fixed answer, pinned to its own bytes.
const ANSWER = {
  ok: true,
  result: {
    calendars: [
      { id: "cal-1", title: "Lorem é", writable: true },
      { id: "cal-2", title: "Ipsum", writable: false },
    ],
  },
}
const HELPER_SCRIPT = `#!/bin/sh\n/bin/cat >/dev/null\nprintf '%s' '${JSON.stringify(ANSWER)}'\n`
// Every synthetic Helper has these bytes, so they all have this digest. It is the hash the
// gate is pinned to and the one a bridge started from the same build reports (#964).
const PINNED = createHash("sha256").update(HELPER_SCRIPT).digest("hex")
function helper(): { path: string; sha256: string } {
  const dir = mkdtempSync(join(tmpdir(), "eido-apple-bridge-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "helper")
  writeFileSync(path, HELPER_SCRIPT, { mode: 0o700 })
  return { path, sha256: PINNED }
}

const isStatus = (request: unknown): boolean =>
  typeof request === "object" &&
  request !== null &&
  "op" in request &&
  request.op === "status"

/** A fake bridge from the pinned build: `answer` for EventKit, the pin for `status`. */
async function fake(
  answer: (request: unknown) => FakeAnswer,
  reportedBuild: string = PINNED
) {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  const bridge = await startFakeSessionBridge(
    (request) =>
      isStatus(request)
        ? { json: statusAnswer(reportedBuild) }
        : answer(request),
    join(dir, "bridge.sock")
  )
  cleanups.push(bridge.close)
  return bridge
}

const request = { operation: "list_calendars", args: {} } as const
const darwin = { platform: "darwin" } as const

// The Helper and Unix sockets are macOS-only; these tests do not run on Windows.
const unix = process.platform === "win32" ? describe.skip : describe

unix("EventKit through the session bridge", () => {
  test("sends the checked request as an eventkit op and returns what the Helper would", async () => {
    const pin = helper()
    const direct = await createAppleRunner(pin, darwin)(request)
    expect(spawned.calls).toBe(1)
    spawned.calls = 0

    const bridge = await fake(() => ({ json: ANSWER }))
    const viaBridge = await createAppleRunner(pin, {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })(request)

    expect(viaBridge).toEqual(direct)
    expect(viaBridge).toEqual(ANSWER.result)
    expect(bridge.requests).toEqual([
      { op: "status" },
      { op: "eventkit", request: { operation: "list_calendars", args: {} } },
    ])
    expect(spawned.calls).toBe(0)
  })

  test("a Helper whose bytes do not match the pin never reaches the bridge", async () => {
    const pin = helper()
    const bridge = await fake(() => ({ json: ANSWER }))
    const run = createAppleRunner(
      { path: pin.path, sha256: "0".repeat(64) },
      {
        ...darwin,
        bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
      }
    )
    await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
    expect(bridge.connections()).toBe(0)
  })

  test("a request outside the schema never reaches the bridge", async () => {
    const bridge = await fake(() => ({ json: ANSWER }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    await expect(
      run({
        operation: "list_events",
        args: { calendarId: "", start: "bad", end: "bad" },
      })
    ).rejects.toMatchObject({ code: "invalid_request" })
    expect(bridge.connections()).toBe(0)
  })

  test("a missing socket is session_unavailable and nothing is spawned", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(join(dir, "absent.sock"), TEST_OWNER_UID),
    })
    await expect(run(request)).rejects.toMatchObject({
      name: "AppleError",
      code: "session_unavailable",
    })
    expect(spawned.calls).toBe(0)
  })

  test("a refused connection is session_unavailable and nothing is spawned", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const live = join(dir, "live.sock")
    const stale = join(dir, "stale.sock")
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(live, resolve))
    renameSync(live, stale)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(stale, TEST_OWNER_UID),
    })
    await expect(run(request)).rejects.toMatchObject({
      code: "session_unavailable",
    })
    expect(spawned.calls).toBe(0)
  })

  test("a keyed write sends its key in the request, and a replayed answer is returned as the result", async () => {
    const bridge = await fake(() => ({
      json: { ok: true, result: { id: "event-1" } },
    }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    const write = {
      operation: "complete_reminder",
      args: { id: "reminder-1" },
    } as const
    await expect(run(write, { idempotencyKey: "intent-9" })).resolves.toEqual({
      id: "event-1",
    })
    expect(bridge.requests).toEqual([
      { op: "status" },
      { op: "eventkit", request: write, idempotencyKey: "intent-9" },
    ])
    expect(validateGateSessionBridgeRequest(bridge.requests[0]).ok).toBe(true)
    expect(validateGateSessionBridgeRequest(bridge.requests[1]).ok).toBe(true)
  })

  test("a read never sends the key it was given", async () => {
    const bridge = await fake(() => ({ json: ANSWER }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    await run(request, { idempotencyKey: "intent-9" })
    expect(bridge.requests).toEqual([
      { op: "status" },
      { op: "eventkit", request },
    ])
  })

  test("the Helper's own refusal code passes through", async () => {
    const bridge = await fake(() => ({
      json: { ok: false, code: "not_found" },
    }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    await expect(run(request)).rejects.toMatchObject({ code: "not_found" })
  })

  // Only the bridge's own code is an answer about the request; every other failure after the
  // request was sent leaves the outcome unknown (#912).
  test.each([
    [
      "a bridge code the Helper does not use",
      { json: { ok: false, code: "unknown_op" } },
      false,
    ],
    [
      "a bridge refusal of the request's own form",
      { json: { ok: false, code: "invalid_request" } },
      false,
    ],
    [
      "a bridge refusal of the request's size",
      { json: { ok: false, code: "frame_too_large" } },
      false,
    ],
    // The bridge stopped waiting for EventKit at its limit, or refused a repeat of a key whose
    // first attempt has no outcome (#911): the write may have happened.
    [
      "the bridge's timeout code",
      { json: { ok: false, code: "timeout" } },
      true,
    ],
    ["an answer outside the schema", { json: { ok: true } }, true],
    [
      "an answer over the Helper's 1 MiB limit",
      { json: { ok: true, result: { pad: "x".repeat(APPLE_MAX_BYTES) } } },
      true,
    ],
    ["a dropped connection", { raw: Buffer.from([0, 0]) }, true],
  ] satisfies [string, FakeAnswer, boolean][])(
    "%s is unavailable",
    async (_name, answer, unknown) => {
      const bridge = await fake(() => answer)
      const run = createAppleRunner(helper(), {
        ...darwin,
        bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
      })
      const error = await run(request).catch((e: unknown) => e)
      expect(error).toMatchObject({ code: "unavailable" })
      expect(sentNothing(error)).toBe(false)
      expect(outcomeUnknown(error)).toBe(unknown)
    }
  )

  test("the deadline applies to the bridge call", async () => {
    const bridge = await fake(() => ({ hang: true }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      timeoutMs: 100,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
  })

  test("calls beyond the concurrency limit are refused, and the slots free up", async () => {
    const bridge = await fake(() => ({ hang: true }))
    const run = createAppleRunner(helper(), {
      ...darwin,
      timeoutMs: 300,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    const held = Array.from({ length: APPLE_MAX_CONCURRENT }, () =>
      run(request).catch((e: unknown) => e)
    )
    // Let every held call get past the pin check and open its connections: one for the build
    // check, answered, and one for the request, which hangs.
    await vi.waitFor(() =>
      expect(bridge.connections()).toBe(2 * APPLE_MAX_CONCURRENT)
    )
    await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
    expect(bridge.connections()).toBe(2 * APPLE_MAX_CONCURRENT)
    await Promise.all(held)
    // Every held call timed out and gave its slot back, so a new call connects again.
    await run(request).catch(() => undefined)
    expect(bridge.connections()).toBe(2 * APPLE_MAX_CONCURRENT + 2)
  })
})

// The bridge reports the SHA-256 of its own executable; the gate sends no EventKit request
// unless it equals the pin (#964).
unix("EventKit build check through the session bridge", () => {
  const OTHER = "1".repeat(64)

  test("a bridge from another build is refused before the request is sent, and not retried", async () => {
    const bridge = await fake(() => ({ json: ANSWER }), OTHER)
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    const error = await run(request).catch((e: unknown) => e)
    expect(error).toMatchObject({ name: "AppleError", code: "unavailable" })
    // Nothing of the EventKit request was sent, so the outcome is not unknown, and the bridge was
    // asked once.
    expect(bridge.requests).toEqual([{ op: "status" }])
    expect(bridge.connections()).toBe(1)
    expect(outcomeUnknown(error)).toBe(false)
    expect(sentNothing(error)).toBe(false)
  })

  test("every later call asks again, so a bridge restarted on another build is caught", async () => {
    let reported = PINNED
    const bridge = await startFakeSessionBridge(
      (sent) =>
        isStatus(sent) ? { json: statusAnswer(reported) } : { json: ANSWER },
      join(
        (() => {
          const made = socketDir()
          cleanups.push(made.remove)
          return made.dir
        })(),
        "bridge.sock"
      )
    )
    cleanups.push(bridge.close)
    const run = createAppleRunner(helper(), {
      ...darwin,
      bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
    })
    await expect(run(request)).resolves.toEqual(ANSWER.result)
    reported = OTHER
    await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
    expect(bridge.requests).toEqual([
      { op: "status" },
      { op: "eventkit", request },
      { op: "status" },
    ])
  })

  test.each([
    [
      "a bridge that does not know the status op",
      { json: { ok: false, code: "unknown_op" } },
    ],
    ["a bridge refusal", { json: { ok: false, code: "unavailable" } }],
    [
      "an answer that carries stdout, not a hash",
      { json: { ok: true, result: { stdoutBase64: "" } } },
    ],
    ["an answer outside the schema", { json: { ok: true } }],
    [
      "a hash in upper case",
      { json: statusAnswer(PINNED.toUpperCase().replace(/[0-9]/g, "A")) },
    ],
    ["a dropped connection", { raw: Buffer.from([0, 0]) }],
  ] satisfies [string, FakeAnswer][])(
    "%s is refused before the request is sent",
    async (_name, answer) => {
      const { dir, remove } = socketDir()
      cleanups.push(remove)
      const bridge = await startFakeSessionBridge(
        () => answer,
        join(dir, "bridge.sock")
      )
      cleanups.push(bridge.close, remove)
      const run = createAppleRunner(helper(), {
        ...darwin,
        bridge: createSessionBridge(bridge.socketPath, TEST_OWNER_UID),
      })
      const error = await run(request).catch((e: unknown) => e)
      expect(error).toMatchObject({ name: "AppleError", code: "unavailable" })
      expect(bridge.requests).toEqual([{ op: "status" }])
      expect(outcomeUnknown(error)).toBe(false)
    }
  )

  test("a bridge that cannot be reached for the check is session_unavailable and the approval is released", async () => {
    const calls: unknown[] = []
    const bridge: SessionBridge = {
      call: (sent) => {
        calls.push(sent)
        return Promise.reject(new SessionUnavailableError())
      },
    }
    const error = await createAppleRunner(helper(), { ...darwin, bridge })(
      request
    ).catch((e: unknown) => e)
    expect(error).toMatchObject({
      name: "AppleError",
      code: "session_unavailable",
    })
    expect(sentNothing(error)).toBe(true)
    expect(calls).toEqual([{ op: "status" }])
  })

  test("a check that fails after it was sent is unavailable, and the EventKit request is never sent", async () => {
    const calls: unknown[] = []
    const bridge: SessionBridge = {
      call: (sent) => {
        calls.push(sent)
        return Promise.reject(new SessionBridgeOutcomeUnknownError())
      },
    }
    const error = await createAppleRunner(helper(), { ...darwin, bridge })(
      request
    ).catch((e: unknown) => e)
    expect(error).toMatchObject({ name: "AppleError", code: "unavailable" })
    // The status op changes nothing, so a failed check never makes the write's outcome unknown.
    expect(outcomeUnknown(error)).toBe(false)
    expect(calls).toEqual([{ op: "status" }])
  })
})

// These need no listener, but the runner's pin check relies on Unix file modes, so they skip on
// Windows like the rest of this file.
unix("EventKit bridge deadline and causes", () => {
  test("with no deadline given it waits past the bridge's worst case for a 30 s EventKit call", async () => {
    const bridge = answeringBridge(ANSWER, PINNED)
    await createAppleRunner(helper(), { ...darwin, bridge })(request)
    expect(bridge.calls).toEqual([
      // The status call needs no EventKit time: the bridge's receive and reply limits and margin.
      expect.objectContaining({ timeoutMs: 25_000 }),
      expect.objectContaining({ timeoutMs: 55_000 }),
    ])
  })

  test.each([
    [
      "nothing was sent",
      new SessionUnavailableError(),
      "session_unavailable",
      true,
      false,
    ],
    [
      "the outcome is unknown",
      new SessionBridgeOutcomeUnknownError(),
      "unavailable",
      false,
      true,
    ],
  ])(
    "a bridge error saying %s keeps saying it",
    async (_name, cause, code, nothing, unknown) => {
      const bridge: SessionBridge = {
        call: (sent) =>
          sent.op === "status"
            ? Promise.resolve(statusAnswer(PINNED))
            : Promise.reject(cause),
      }
      const error = await createAppleRunner(helper(), {
        ...darwin,
        bridge,
      })(request).catch((e: unknown) => e)
      expect(error).toMatchObject({ name: "AppleError", code })
      expect(sentNothing(error)).toBe(nothing)
      expect(outcomeUnknown(error)).toBe(unknown)
    }
  )
})
