import { renameSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  TEST_OWNER_UID,
  socketDir,
  startFakeSessionBridge,
} from "../session-bridge/fake-session-bridge.test-support"
import type { FakeAnswer } from "../session-bridge/fake-session-bridge.test-support"
import type { Lstat } from "../trusted-ancestors"
import {
  CHAT_A,
  CHAT_B,
  CONVERSATIONS,
  textMessage,
} from "./fake-messages-reader.test-support"
import {
  MessagesReaderError,
  NAMES_MAX_HANDLES,
  READER_MAX_REQUEST_BYTES,
  READER_MAX_RESPONSE_BYTES,
  createMessagesReader,
} from "./reader-client"
import type { MessagesReaderFailure } from "./reader-client"

// The reader speaks the session bridge's framing (ADR 0017, decision 3), so the bridge's fake
// stands in for it over a real Unix socket. Unix sockets exist only where the reader runs.
const unix = process.platform === "win32" ? describe.skip : describe

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fake(answer: (request: unknown) => FakeAnswer) {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  const reader = await startFakeSessionBridge(answer, join(dir, "reader.sock"))
  cleanups.push(reader.close)
  return reader
}

const ok = (result: unknown): FakeAnswer => ({ json: { ok: true, result } })

async function failureOf(
  work: Promise<unknown>
): Promise<MessagesReaderFailure> {
  try {
    await work
  } catch (error) {
    if (error instanceof MessagesReaderError) return error.code
    throw error
  }
  throw new Error("the call resolved")
}

test("refuses a socket path that is not absolute, naming the reader's variable", () => {
  expect(() => createMessagesReader("run/reader.sock", TEST_OWNER_UID)).toThrow(
    "EIDO_MESSAGES_READER_SOCKET must be an absolute path"
  )
})

unix("the Messages reader client", () => {
  test("sends each op framed as the reader's schema and returns its parsed result", async () => {
    const page = {
      messages: [textMessage(7, CHAT_A, "invented text")],
      nextCursor: { rowid: 7, changedAt: "12" },
      more: true,
    }
    const reader = await fake((request) => {
      const op =
        typeof request === "object" && request !== null && "op" in request
          ? request.op
          : undefined
      if (op === "status")
        return ok({ buildSha256: "d".repeat(64), fullDiskAccess: true })
      if (op === "conversations") return ok({ conversations: CONVERSATIONS })
      if (op === "sync") return ok(page)
      if (op === "tail") return ok({ messages: [textMessage(9, CHAT_A, "x")] })
      return ok({ present: ["msg-7"] })
    })
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await client.status()).toEqual({
      buildSha256: "d".repeat(64),
      fullDiskAccess: true,
    })
    expect(await client.conversations()).toEqual(CONVERSATIONS)
    expect(await client.sync([CHAT_A, CHAT_B], null, 50)).toEqual(page)
    expect(await client.present([CHAT_A], ["msg-7", "msg-8"])).toEqual([
      "msg-7",
    ])
    expect(await client.tail(CHAT_A, 5)).toEqual([textMessage(9, CHAT_A, "x")])
    expect(reader.requests).toEqual([
      { op: "status" },
      { op: "conversations" },
      { op: "sync", chats: [CHAT_A, CHAT_B], cursor: null, limit: 50 },
      { op: "present", chats: [CHAT_A], guids: ["msg-7", "msg-8"] },
      { op: "tail", chat: CHAT_A, limit: 5 },
    ])
  })

  test("sends nothing to a socket another uid owns", async () => {
    const reader = await fake(() => ok({ conversations: [] }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID + 1)
    expect(await failureOf(client.conversations())).toBe("session_unavailable")
    expect(reader.connections()).toBe(0)
  })

  test("sends nothing to a path that is not a socket", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const path = join(dir, "reader.sock")
    writeFileSync(path, "", { mode: 0o600 })
    const client = createMessagesReader(path, TEST_OWNER_UID)
    expect(await failureOf(client.status())).toBe("unavailable")
  })

  test("is session_unavailable when the socket is absent", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const client = createMessagesReader(
      join(dir, "reader.sock"),
      TEST_OWNER_UID
    )
    expect(await failureOf(client.status())).toBe("session_unavailable")
  })

  test("is unavailable when the socket cannot be inspected", async () => {
    const lstat: Lstat = () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    }
    const client = createMessagesReader(
      "/srv/run/reader.sock",
      TEST_OWNER_UID,
      lstat
    )
    expect(await failureOf(client.status())).toBe("unavailable")
  })

  test("is session_unavailable when nothing listens on the socket", async () => {
    const { dir, remove } = socketDir()
    cleanups.push(remove)
    const live = join(dir, "live.sock")
    const stale = join(dir, "reader.sock")
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(live, resolve))
    renameSync(live, stale)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const client = createMessagesReader(stale, TEST_OWNER_UID)
    expect(await failureOf(client.status())).toBe("session_unavailable")
  })

  test("refuses a reply frame longer than 16 MiB without reading it", async () => {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(READER_MAX_RESPONSE_BYTES + 1, 0)
    const reader = await fake(() => ({ raw: header }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.conversations())).toBe("unavailable")
  })

  test("is unavailable when the reply does not arrive before the deadline", async () => {
    const reader = await fake(() => ({ hang: true }))
    const client = createMessagesReader(
      reader.socketPath,
      TEST_OWNER_UID,
      undefined,
      50
    )
    expect(await failureOf(client.status())).toBe("unavailable")
  })

  test.each<[string, FakeAnswer]>([
    ["a reply that is not JSON", { raw: frameOf(Buffer.from("not json")) }],
    ["an envelope outside the schema", { json: { ok: "yes", result: {} } }],
    [
      "an error code the schema does not list",
      { json: { ok: false, code: "exploded" } },
    ],
    [
      "a status result outside its own schema",
      ok({ buildSha256: "short", fullDiskAccess: true }),
    ],
  ])("refuses %s as bad_reply", async (_name, answer) => {
    const reader = await fake(() => answer)
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.status())).toBe("bad_reply")
  })

  test("refuses a sync page whose message is outside the schema", async () => {
    const reader = await fake(() =>
      ok({
        messages: [{ ...textMessage(1, CHAT_A, "invented"), rowid: 0 }],
        nextCursor: { rowid: 1, changedAt: "0" },
        more: false,
      })
    )
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.sync([CHAT_A], null, 10))).toBe("bad_reply")
  })

  test.each([
    "schema_mismatch",
    "no_full_disk_access",
    "not_permitted",
  ] as const)("passes the reader's %s code through", async (code) => {
    const reader = await fake(() => ({ json: { ok: false, code } }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.conversations())).toBe(code)
  })

  test("never sends a request outside the reader's schema", async () => {
    const reader = await fake(() => ok({ present: [] }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.sync([CHAT_A], null, 0))).toBe(
      "invalid_request"
    )
    expect(await failureOf(client.present([], ["msg-1"]))).toBe(
      "invalid_request"
    )
    expect(reader.connections()).toBe(0)
  })

  const opOf = (request: unknown): unknown =>
    typeof request === "object" && request !== null && "op" in request
      ? request.op
      : undefined
  const handlesOf = (request: unknown): string[] =>
    typeof request === "object" &&
    request !== null &&
    "handles" in request &&
    Array.isArray(request.handles)
      ? request.handles.map(String)
      : []

  test("gives the names of the asked handles, each asked once", async () => {
    const reader = await fake(() =>
      ok({
        contacts: "granted",
        names: [
          { handle: "+15555550123", name: "Ada Example" },
          { handle: "+15555550199", name: "Never Asked" },
        ],
      })
    )
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(
      await client.names(["+15555550123", "+15555550123", "x@example.org"])
    ).toEqual({
      contacts: "granted",
      names: new Map([["+15555550123", "Ada Example"]]),
    })
    expect(reader.requests).toEqual([
      { op: "names", handles: ["+15555550123", "x@example.org"] },
    ])
  })

  test("splits a long list of handles by count and by bytes, and stops at the most it asks", async () => {
    const reader = await fake((request) =>
      ok({
        contacts: "granted",
        names: handlesOf(request)
          .slice(0, 1)
          .map((handle) => ({ handle, name: "First Example" })),
      })
    )
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    const short = Array.from({ length: 4001 }, (_, i) => `h${String(i)}`)
    const found = await client.names(short)
    expect(reader.requests.map((r) => handlesOf(r).length)).toEqual([
      2000, 2000, 1,
    ])
    expect(found === "outdated" ? [] : [...found.names.keys()]).toEqual([
      "h0",
      "h2000",
      "h4000",
    ])

    reader.requests.length = 0
    // 320 characters of three bytes each: 2000 of them are over the frame limit.
    const wide = Array.from({ length: NAMES_MAX_HANDLES + 5 }, (_, i) =>
      String(i).padEnd(320, "\u4e00")
    )
    await client.names(wide)
    const sizes = reader.requests.map((r) =>
      Buffer.byteLength(JSON.stringify(r), "utf8")
    )
    expect(Math.max(...sizes)).toBeLessThanOrEqual(READER_MAX_REQUEST_BYTES)
    expect(reader.requests.flatMap(handlesOf)).toEqual(
      wide.slice(0, NAMES_MAX_HANDLES)
    )
  }, 30_000)

  test("without the Contacts permission there are no names, and one request says so", async () => {
    const reader = await fake(() => ok({ contacts: "denied", names: [] }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    const handles = Array.from({ length: 2001 }, (_, i) => `h${String(i)}`)
    expect(await client.names(handles)).toEqual({
      contacts: "denied",
      names: new Map(),
    })
    expect(reader.requests).toHaveLength(1)
  })

  test("a reader older than the requests is outdated, not failed", async () => {
    const reader = await fake((request) =>
      opOf(request) === "status"
        ? ok({ buildSha256: "d".repeat(64), fullDiskAccess: true })
        : { json: { ok: false, code: "invalid_request" } }
    )
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await client.names(["+15555550123"])).toBe("outdated")
    // With nobody to name, the status says it.
    expect(await client.names([])).toBe("outdated")
    expect(await client.askContacts()).toBe("outdated")
    // An operation every reader knows is still refused as before.
    expect(await failureOf(client.conversations())).toBe("invalid_request")
  })

  test("any other refusal of a names request is a failure", async () => {
    const reader = await fake(() => ({
      json: { ok: false, code: "unavailable" },
    }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(await failureOf(client.names(["+15555550123"]))).toBe("unavailable")
    expect(await failureOf(client.askContacts())).toBe("unavailable")
  })

  test("two asks for Contacts at once make one request, and a later one makes its own", async () => {
    const reader = await fake(() => ok({ contacts: "granted" }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    expect(
      await Promise.all([client.askContacts(), client.askContacts()])
    ).toEqual(["granted", "granted"])
    expect(reader.requests).toEqual([{ op: "ask_contacts" }])
    await client.askContacts()
    expect(reader.requests).toHaveLength(2)
  })

  test("never sends a request over 1 MiB", async () => {
    const reader = await fake(() => ok({ present: [] }))
    const client = createMessagesReader(reader.socketPath, TEST_OWNER_UID)
    const chats = Array.from({ length: 200 }, (_, i) =>
      `chat-${String(i)}-`.padEnd(256, "x")
    )
    const guids = Array.from({ length: 5000 }, (_, i) =>
      `msg-${String(i)}-`.padEnd(256, "y")
    )
    expect(await failureOf(client.present(chats, guids))).toBe(
      "frame_too_large"
    )
    expect(reader.connections()).toBe(0)
  })
})

function frameOf(body: Buffer): Buffer {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}
