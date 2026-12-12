import { chmodSync, lstatSync, renameSync, writeFileSync } from "node:fs"
import { connect, createServer } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  BRIDGE_MAX_REQUEST_BYTES,
  SOCKET_PATH_MAX_BYTES,
  SessionBridgeError,
  SessionBridgeOutcomeUnknownError,
  SessionBridgeRefusal,
  SessionUnavailableError,
  bridgeResponseLimit,
  bridgeStdout,
  bridgeTimeout,
  connectionError,
  createSessionBridge,
  deadlineError,
  frameReader,
  outcomeUnknown,
  parseFrameBody,
  sentNothing,
} from "./client"
import {
  TEST_OWNER_UID,
  answeringBridge,
  frame,
  socketDir,
  startFakeSessionBridge,
} from "./fake-session-bridge.test-support"
import type { SessionBridgeRequest } from "./client"
import type { Lstat } from "../trusted-ancestors"
import type { FakeAnswer } from "./fake-session-bridge.test-support"

// Unix sockets and the plane split are macOS-only (#781); the gate on Windows never has a
// session bridge, so the socket tests do not run there. Answer handling runs everywhere.
const unix = process.platform === "win32" ? describe.skip : describe

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fake(answer: (request: unknown) => FakeAnswer) {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  const bridge = await startFakeSessionBridge(answer, join(dir, "bridge.sock"))
  cleanups.push(bridge.close)
  return bridge
}

/** A socket file nothing listens on, as a crashed bridge leaves behind. */
async function staleSocket(): Promise<string> {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  const live = join(dir, "live.sock")
  const stale = join(dir, "stale.sock")
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(live, resolve))
  // Closing unlinks the path it listened on; the renamed file stays, with no listener.
  renameSync(live, stale)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return stale
}

const call = { timeoutMs: 2000, maxResponseBytes: 1024 }
const things: Extract<SessionBridgeRequest, { op: "things" }> = {
  op: "things",
  script: "list-areas",
  sha256: "a".repeat(64),
  argv: [],
}

test("refuses a socket path that is not absolute", () => {
  expect(() => createSessionBridge("run/bridge.sock", TEST_OWNER_UID)).toThrow(
    "EIDO_SESSION_BRIDGE_SOCKET must be an absolute path"
  )
})

// The path checks and the frame and body decoding need no listening socket, so these run on
// every platform.
describe("session bridge client checks", () => {
  test("a missing socket is session_unavailable", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const error = await createSessionBridge(
      join(dir, "absent.sock"),
      TEST_OWNER_UID
    )
      .call(things, call)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionUnavailableError)
    expect(error).toMatchObject({ code: "session_unavailable" })
  })

  test("never connects to a path that is not a socket", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const file = join(dir, "bridge.sock")
    writeFileSync(file, "")
    await expect(
      createSessionBridge(file, TEST_OWNER_UID).call(things, call)
    ).rejects.toThrow("session bridge path is not a socket")
  })

  test("a socket another uid owns is session_unavailable, not a missing session", async () => {
    // A double reports a socket owned by someone else; had the owner check been skipped, the
    // connect to this absent path would fail with the plain "unavailable" message instead.
    const lstat: Lstat = (path) => ({
      uid: path.endsWith(".sock") ? TEST_OWNER_UID + 1 : 0,
      mode: 0o755,
      isDirectory: () => !path.endsWith(".sock"),
      isSocket: () => path.endsWith(".sock"),
    })
    const error = await createSessionBridge(
      "/srv/run/bridge.sock",
      TEST_OWNER_UID,
      lstat
    )
      .call(things, call)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionUnavailableError)
    expect(error).toMatchObject({
      code: "session_unavailable",
      message: "session bridge socket is not the owner's",
    })
  })

  test("refuses a request over the bridge's 8 MiB limit before looking at the socket", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const big = {
      op: "file",
      request: "x".repeat(BRIDGE_MAX_REQUEST_BYTES),
      sha256: "b".repeat(64),
    } as const
    // The path is absent: had the size check come later, this would be session_unavailable.
    await expect(
      createSessionBridge(join(dir, "absent.sock"), TEST_OWNER_UID).call(
        big,
        call
      )
    ).rejects.toThrow("session bridge request too large")
  })

  const read = (chunks: Buffer[], limit = 16) => {
    const reader = frameReader(limit)
    for (const chunk of chunks) {
      const refused = reader.push(chunk)
      if (refused !== undefined) return refused
    }
    const frame = reader.end()
    return "refused" in frame ? frame.refused : frame.body.toString("utf8")
  }

  test("reads a frame whose header and body arrive split across chunks", () => {
    const whole = frame({ a: 1 })
    expect(
      read([whole.subarray(0, 2), whole.subarray(2, 5), whole.subarray(5)])
    ).toBe('{"a":1}')
  })

  test("accepts a body exactly at the limit", () => {
    expect(read([frame("x".repeat(14))], 16)).toBe('"' + "x".repeat(14) + '"')
  })

  test.each([
    [
      "a zero length",
      [Buffer.from([0, 0, 0, 0])],
      "session bridge frame refused",
    ],
    [
      "a length over the limit",
      [Buffer.from([0, 0, 0, 17])],
      "session bridge frame refused",
    ],
    [
      "bytes after the frame",
      [frame({ ok: true }), Buffer.from("x")],
      "session bridge sent extra bytes",
    ],
    [
      "a close inside the body",
      [frame({ ok: true }).subarray(0, 6)],
      "session bridge closed early",
    ],
    [
      "a close inside the header",
      [Buffer.from([0, 0])],
      "session bridge closed early",
    ],
    ["a close before any byte", [], "session bridge closed early"],
  ])("refuses %s", (_name, chunks, message) => {
    expect(read(chunks)).toBe(message)
  })

  test("parses a body as JSON and refuses one that is not as an unknown outcome", () => {
    expect(parseFrameBody(Buffer.from('{"ok":true}'))).toEqual({ ok: true })
    const error = (() => {
      try {
        return parseFrameBody(Buffer.from("{no"))
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(error).toMatchObject({
      message: "session bridge answer is not JSON",
    })
  })
})

unix("session bridge client", () => {
  test("sends one framed request and returns the framed answer parsed", async () => {
    const bridge = await fake(() => ({ json: { ok: true, result: [1, "é"] } }))
    const answer = await createSessionBridge(
      bridge.socketPath,
      TEST_OWNER_UID
    ).call(things, call)
    expect(answer).toEqual({ ok: true, result: [1, "é"] })
    expect(bridge.requests).toEqual([
      { op: "things", script: "list-areas", sha256: "a".repeat(64), argv: [] },
    ])
  })

  test("a socket replaced after start by another uid's is refused before any byte is sent", async () => {
    const bridge = await fake(() => ({ json: { ok: true } }))
    let replaced = false
    // Real ownership never changes in tests: after the swap, the double reports the socket
    // at the same path as another uid's, everything else as the real tree has it.
    const lstat: Lstat = (path) => {
      const stat = lstatSync(path)
      if (!replaced || path !== bridge.socketPath) return stat
      return {
        uid: TEST_OWNER_UID + 1,
        mode: stat.mode,
        isDirectory: () => stat.isDirectory(),
        isSocket: () => stat.isSocket(),
      }
    }
    const client = createSessionBridge(bridge.socketPath, TEST_OWNER_UID, lstat)
    expect(await client.call(things, call)).toEqual({ ok: true })
    replaced = true
    const error = await client.call(things, call).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionUnavailableError)
    expect(error).toMatchObject({ code: "session_unavailable" })
    expect(bridge.connections()).toBe(1)
    expect(bridge.requests).toHaveLength(1)
  })

  test("a socket or directory made group-writable after start is refused before connecting", async () => {
    const bridge = await fake(() => ({ json: { ok: true } }))
    const client = createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
    expect(await client.call(things, call)).toEqual({ ok: true })
    chmodSync(bridge.socketPath, 0o660)
    await expect(client.call(things, call)).rejects.toMatchObject({
      code: "session_unavailable",
    })
    chmodSync(bridge.socketPath, 0o600)
    const dir = join(bridge.socketPath, "..")
    chmodSync(dir, 0o770)
    cleanups.push(() => chmodSync(dir, 0o700))
    await expect(client.call(things, call)).rejects.toMatchObject({
      code: "session_unavailable",
    })
    expect(bridge.connections()).toBe(1)
  })

  test("a socket that refuses the connection is session_unavailable", async () => {
    const error = await createSessionBridge(await staleSocket(), TEST_OWNER_UID)
      .call(things, call)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionUnavailableError)
    expect(sentNothing(error)).toBe(true)
  })

  test("an unreadable path is a bridge failure, not a missing session", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const file = join(dir, "file")
    writeFileSync(file, "")
    // lstat through a regular file as if it were a directory fails with ENOTDIR.
    const error = await createSessionBridge(
      join(file, "bridge.sock"),
      TEST_OWNER_UID
    )
      .call(things, call)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionBridgeError)
    expect(error).toMatchObject({
      message: "session bridge socket unreadable",
    })
  })

  test.each([
    [
      "a refused header",
      Buffer.from([0, 0, 0, 0]),
      "session bridge frame refused",
    ],
    [
      "a close inside the body",
      frame({ ok: true }).subarray(0, 6),
      "session bridge closed early",
    ],
    [
      "a body that is not JSON",
      Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("{no")]),
      "session bridge answer is not JSON",
    ],
  ])(
    "a frame with %s after the request was sent is an unknown outcome",
    async (_name, raw, message) => {
      const bridge = await fake(() => ({ raw }))
      const error = await createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
        .call(things, call)
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
      expect(error).toMatchObject({ message })
      expect(sentNothing(error)).toBe(false)
      expect(bridge.requests).toEqual([things])
    }
  )

  test("gives up at the deadline when the bridge never answers", async () => {
    const bridge = await fake(() => ({ hang: true }))
    await expect(
      createSessionBridge(bridge.socketPath, TEST_OWNER_UID).call(things, {
        timeoutMs: 100,
        maxResponseBytes: 1024,
      })
    ).rejects.toThrow("session bridge timed out")
  })

  test("a deadline after the request was written is an unknown outcome, not unavailable", async () => {
    const bridge = await fake(() => ({ hang: true }))
    const error = await createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
      .call(things, { timeoutMs: 100, maxResponseBytes: 1024 })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(sentNothing(error)).toBe(false)
    expect(outcomeUnknown(error)).toBe(true)
    expect(bridge.requests).toEqual([things])
  })

  test("a connection the bridge drops unread is an unknown outcome, not unavailable", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const path = join(dir, "bridge.sock")
    // Like the bridge's ninth concurrent connection: closed with no response.
    const server = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.listen(path, resolve))
    chmodSync(path, 0o600)
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    )
    const error = await createSessionBridge(path, TEST_OWNER_UID)
      .call(things, call)
      .catch((e: unknown) => e)
    // The gate cannot tell a close before the read from a bridge that ran the op and died.
    expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(sentNothing(error)).toBe(false)
  })

  test.each([
    ["with no reply at all", Buffer.alloc(0)],
    ["after half a reply frame", Buffer.from([0, 0, 0, 40, 0x7b, 0x22])],
  ])(
    "a bridge that read the whole request and then closed %s is an unknown outcome, never session_unavailable (#922)",
    async (_name, raw) => {
      const bridge = await fake(() => ({ raw }))
      const error = await createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
        .call(things, call)
        .catch((e: unknown) => e)
      // The request reached the bridge in full, so it may have run before the connection ended.
      expect(bridge.requests).toHaveLength(1)
      expect(error).not.toBeInstanceOf(SessionUnavailableError)
      expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
      expect(sentNothing(error)).toBe(false)
    }
  )

  test("a connection broken while the request is being written is an unknown outcome", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const path = join(dir, "bridge.sock")
    let received = 0
    // Drops the connection on the first bytes, while most of a large request is still unsent.
    const server = createServer((socket) => {
      socket.on("error", () => undefined)
      socket.once("data", (chunk: Buffer) => {
        received += chunk.length
        socket.destroy()
      })
    })
    await new Promise<void>((resolve) => server.listen(path, resolve))
    chmodSync(path, 0o600)
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    )
    const large = { ...things, argv: ["x".repeat(4 * 1024 * 1024)] }
    const error = await createSessionBridge(path, TEST_OWNER_UID)
      .call(large, call)
      .catch((e: unknown) => e)
    expect(received).toBeGreaterThan(0)
    expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(sentNothing(error)).toBe(false)
  })
})

describe("what a connection error says was sent", () => {
  const reset = Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
  })
  const missing = Object.assign(new Error("connect ENOENT"), {
    code: "ENOENT",
  })

  test("a reset after the request was written is an unknown outcome, never unavailable", () => {
    const error = connectionError(true, reset)
    expect(error).not.toBeInstanceOf(SessionUnavailableError)
    expect(error).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(sentNothing(error)).toBe(false)
    expect(outcomeUnknown(error)).toBe(true)
  })

  test("once the connection opened even an absent-socket code is not unavailable", () => {
    expect(connectionError(true, missing)).toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
  })

  test.each(["ENOENT", "ECONNREFUSED"])(
    "%s before the connection opened sent nothing",
    (code) => {
      const error = connectionError(
        false,
        Object.assign(new Error(code), { code })
      )
      expect(error).toBeInstanceOf(SessionUnavailableError)
    }
  )

  test("any other error before the connection opened is a plain failure", () => {
    const error = connectionError(false, reset)
    expect(error).toBeInstanceOf(SessionBridgeError)
    expect(sentNothing(error)).toBe(false)
    expect(outcomeUnknown(error)).toBe(false)
  })
})

describe("bridge timeouts", () => {
  // apps/helper/README.md: 10 s to receive the request, the op's own limit, 10 s to write the
  // reply. The gate waits longer than all three together.
  test.each([
    ["Things osascript (10 s)", 10_000, 35_000],
    ["the file helper (30 s)", 30_000, 55_000],
  ])(
    "waits past the bridge's worst case for %s",
    (_name, operation, timeout) => {
      expect(bridgeTimeout(operation)).toBe(timeout)
    }
  )
})

describe("what a bridge error says was sent", () => {
  const unavailable = new SessionUnavailableError()
  const unknown = new SessionBridgeOutcomeUnknownError()
  test.each([
    ["SessionUnavailableError itself", unavailable, true, false],
    [
      "SessionUnavailableError wrapped twice",
      new Error("outer", { cause: new Error("inner", { cause: unavailable }) }),
      true,
      false,
    ],
    ["an unknown outcome", unknown, false, true],
    [
      "an unknown outcome wrapped",
      new Error("outer", { cause: unknown }),
      false,
      true,
    ],
    [
      "a plain bridge failure",
      new SessionBridgeError("closed early"),
      false,
      false,
    ],
    ["a value that is not an Error", "session_unavailable", false, false],
    [
      "a wrapper whose cause is not an Error",
      new Error("outer", { cause: { code: "session_unavailable" } }),
      false,
      false,
    ],
  ])("%s", (_name, error, nothing, unknownOutcome) => {
    expect(sentNothing(error)).toBe(nothing)
    expect(outcomeUnknown(error)).toBe(unknownOutcome)
  })

  test("a deadline before the connection opened sent nothing; one after it may have run", () => {
    expect(deadlineError(false)).toBeInstanceOf(SessionUnavailableError)
    expect(deadlineError(true)).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
  })

  test("a cause chain deeper than eight is not followed", () => {
    let error: Error = unavailable
    for (let i = 0; i < 8; i++) error = new Error(`wrap ${i}`, { cause: error })
    expect(sentNothing(error)).toBe(false)
  })
})

describe("bridge stdout", () => {
  const run = (answer: unknown) =>
    bridgeStdout(answeringBridge(answer), things, call)

  test("decodes the child's stdout", async () => {
    expect(
      (await run({ ok: true, result: { stdoutBase64: "aGnDqQo=" } })).toString(
        "utf8"
      )
    ).toBe("hié\n")
  })

  test("a messages_send answer is decoded and an automation refusal keeps its code", async () => {
    const send: Extract<SessionBridgeRequest, { op: "messages_send" }> = {
      op: "messages_send",
      to: "ada@example.invalid",
      service: "iMessage",
      text: "hi",
      idempotencyKey: "intent-1",
    }
    expect(
      (
        await bridgeStdout(
          answeringBridge({ ok: true, result: { stdoutBase64: "" } }),
          send,
          call
        )
      ).length
    ).toBe(0)
    const refused = await bridgeStdout(
      answeringBridge({ ok: false, code: "automation_denied" }),
      send,
      call
    ).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(SessionBridgeRefusal)
    expect(refused).toMatchObject({ code: "automation_denied" })
  })

  test("a bridge code is a refusal carrying that code, not an unknown outcome", async () => {
    const error = await run({ ok: false, code: "unknown_script" }).catch(
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(SessionBridgeRefusal)
    expect(error).toMatchObject({ code: "unknown_script" })
    expect(outcomeUnknown(error)).toBe(false)
  })

  test.each([
    ["an answer outside the schema", { ok: true, result: { stdout: "aGk=" } }],
    ["a code the bridge does not send", { ok: false, code: "teapot" }],
    [
      "stdout that is not canonical base64",
      { ok: true, result: { stdoutBase64: "aG k=" } },
    ],
  ])("refuses %s as an unknown outcome", async (_name, answer) => {
    await expect(run(answer)).rejects.toBeInstanceOf(
      SessionBridgeOutcomeUnknownError
    )
  })
})

describe("response limit", () => {
  test.each([
    [0, 64],
    [65_536, 87_448],
    [524_288, 699_116],
    [5_242_880, 6_990_572],
    [12_582_912, 16_777_280],
  ])("%i bytes of stdout allow %i bytes of reply", (stdout, limit) => {
    expect(bridgeResponseLimit(stdout)).toBe(limit)
  })

  test("never exceeds the bridge's own 24 MiB frame limit", () => {
    expect(bridgeResponseLimit(100 * 1024 * 1024)).toBe(25_165_824)
  })
})

describe("socket path length", () => {
  const lstat: Lstat = (path) => ({
    uid: 0,
    mode: 0o755,
    isDirectory: () => !path.endsWith(".sock"),
    isSocket: () => path.endsWith(".sock"),
  })
  const pathOf = (bytes: number) =>
    "/srv/run/" +
    "a".repeat(bytes - "/srv/run/".length - ".sock".length) +
    ".sock"

  test("a path of exactly 103 bytes is accepted", () => {
    expect(SOCKET_PATH_MAX_BYTES).toBe(103)
    expect(() =>
      createSessionBridge(pathOf(103), TEST_OWNER_UID, lstat)
    ).not.toThrow()
  })

  test("a path of 104 bytes is a configuration error", () => {
    expect(() =>
      createSessionBridge(pathOf(104), TEST_OWNER_UID, lstat)
    ).toThrow(
      "EIDO_SESSION_BRIDGE_SOCKET must be at most 103 bytes, the longest Unix socket path"
    )
  })

  test("the limit counts bytes, not characters", () => {
    // 60 two-byte characters: 60 characters of name, 120 bytes.
    const path = "/srv/run/" + "é".repeat(50) + ".sock"
    expect(path.length).toBeLessThan(SOCKET_PATH_MAX_BYTES)
    expect(() => createSessionBridge(path, TEST_OWNER_UID, lstat)).toThrow(
      "must be at most 103 bytes"
    )
  })
})

unix("session bridge concurrency and deadline", () => {
  test("a call whose socket check outlasts its deadline is unavailable and never connects", async () => {
    const bridge = await fake(() => ({ json: { ok: true } }))
    const slow: Lstat = (path) => {
      const until = Date.now() + 300
      while (Date.now() < until) {
        // A blocked file system: the check itself takes longer than the whole deadline.
      }
      return lstatSync(path)
    }
    const error = await createSessionBridge(
      bridge.socketPath,
      TEST_OWNER_UID,
      slow
    )
      .call(things, { timeoutMs: 100, maxResponseBytes: 1024 })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SessionUnavailableError)
    expect(error).toMatchObject({ message: "session bridge did not accept" })
    expect(bridge.connections()).toBe(0)
  })

  test("with eight reads in flight a write waits, then connects and succeeds", async () => {
    const bridge = await fake((request) =>
      JSON.stringify(request).includes('"op":"file"')
        ? { json: { ok: true, result: { stdoutBase64: "aGk=" } } }
        : { hang: true }
    )
    const client = createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
    const reads = Array.from({ length: 8 }, () =>
      client
        .call(things, { timeoutMs: 600, maxResponseBytes: 1024 })
        .catch((e: unknown) => e)
    )
    await vi.waitFor(() => expect(bridge.connections()).toBe(8))
    const write = client.call(
      { op: "file", request: "write", sha256: "b".repeat(64) },
      { timeoutMs: 2000, maxResponseBytes: 1024 }
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Eight connections are open and unanswered, so the ninth call has not connected yet.
    expect(bridge.connections()).toBe(8)
    expect(await write).toEqual({ ok: true, result: { stdoutBase64: "aGk=" } })
    expect(bridge.connections()).toBe(9)
    expect(bridge.requests[8]).toEqual({
      op: "file",
      request: "write",
      sha256: "b".repeat(64),
    })
    for (const read of await Promise.all(reads))
      expect(read).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
  }, 30_000)

  test("a slot is freed when a call fails", async () => {
    const bridge = await fake(() => ({ raw: Buffer.from([0, 0, 0, 0]) }))
    const client = createSessionBridge(bridge.socketPath, TEST_OWNER_UID)
    const failures = await Promise.all(
      Array.from({ length: 12 }, () =>
        client.call(things, call).catch((e: unknown) => e)
      )
    )
    // Twelve calls through eight slots: all twelve reach the bridge only if each failure
    // released its slot.
    for (const failure of failures)
      expect(failure).toBeInstanceOf(SessionBridgeOutcomeUnknownError)
    expect(bridge.connections()).toBe(12)
  }, 30_000)

  test("a request frame that is not JSON is dropped by the fake, which keeps serving", async () => {
    const bridge = await fake(() => ({ json: { ok: true } }))
    const closed = await new Promise<boolean>((resolve) => {
      const socket = connect(bridge.socketPath)
      const body = Buffer.from("{no", "utf8")
      const header = Buffer.alloc(4)
      header.writeUInt32BE(body.length, 0)
      socket.on("close", () => resolve(true))
      socket.on("error", () => resolve(true))
      socket.write(Buffer.concat([header, body]))
    })
    expect(closed).toBe(true)
    expect(bridge.requests).toEqual([])
    const answer = await createSessionBridge(
      bridge.socketPath,
      TEST_OWNER_UID
    ).call(things, call)
    expect(answer).toEqual({ ok: true })
  })
})
