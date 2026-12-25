import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  askReaderContacts,
  encodeFrame,
  queryReaderDoctor,
} from "./messages-reader-client.ts"

// A Unix socket path must stay under 104 bytes, so the directory is short, not in the worktree.
let dir: string
let server: Server | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mr-"))
})
afterEach(() => {
  server?.close()
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

/** A reader stand-in: `onRequest` gets the bytes the client sent and the socket to answer on. */
async function listen(
  onRequest: (request: Buffer, socket: Socket) => void
): Promise<string> {
  const path = join(dir, "r.sock")
  server = createServer((socket) => {
    const chunks: Buffer[] = []
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (all.length >= 4 && all.length >= 4 + all.readUInt32BE(0))
        onRequest(all, socket)
    })
    socket.on("error", () => undefined)
  })
  await new Promise<void>((resolve) => server?.listen(path, resolve))
  return path
}

const counts = { chats: 3, messages: 41, handles: 2, attachments: 5 }
const reply = { ok: true, result: { fullDiskAccess: true, counts } }

describe("encodeFrame", () => {
  it("is a 4-byte big-endian length then the JSON text", () => {
    expect([...encodeFrame({ op: "doctor" })]).toEqual([
      0,
      0,
      0,
      15,
      ...Buffer.from('{"op":"doctor"}'),
    ])
  })

  it("counts bytes, not characters", () => {
    expect(encodeFrame("é").readUInt32BE(0)).toBe(4)
  })
})

// The reader is macOS-only (ADR 0017), and Windows reads a socket path as a named pipe, so these
// tests, which listen on a Unix socket file, run on macOS and Linux only.
describe.skipIf(process.platform === "win32")(
  "queryReaderDoctor",
  { timeout: 30_000 },
  () => {
    it("sends exactly one doctor frame and returns the parsed reply", async () => {
      let seen: Buffer | undefined
      const path = await listen((request, socket) => {
        seen = request
        socket.end(encodeFrame(reply))
      })
      expect(await queryReaderDoctor(path)).toEqual({
        kind: "reply",
        body: reply,
      })
      expect(seen?.equals(encodeFrame({ op: "doctor" }))).toBe(true)
    })

    it("asks for Contacts over the same framing", async () => {
      const body = { ok: true, result: { contacts: "granted" } }
      let seen: Buffer | undefined
      const path = await listen((request, socket) => {
        seen = request
        socket.end(encodeFrame(body))
      })
      expect(await askReaderContacts(path)).toEqual({ kind: "reply", body })
      expect(seen?.equals(encodeFrame({ op: "ask_contacts" }))).toBe(true)
    })

    it("assembles a reply that arrives in pieces", async () => {
      const path = await listen((_request, socket) => {
        const frame = encodeFrame(reply)
        socket.write(frame.subarray(0, 2))
        setTimeout(() => socket.end(frame.subarray(2)), 20)
      })
      expect(await queryReaderDoctor(path)).toEqual({
        kind: "reply",
        body: reply,
      })
    })

    it("reports an error envelope as a reply, leaving its meaning to the caller", async () => {
      const body = { ok: false, code: "no_full_disk_access" }
      const path = await listen((_request, socket) => {
        socket.end(encodeFrame(body))
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "reply", body })
    })

    it("is absent when no socket exists at the path", async () => {
      expect(await queryReaderDoctor(join(dir, "none.sock"))).toEqual({
        kind: "absent",
      })
    })

    it("is down when a socket file has nothing listening", async () => {
      const path = join(dir, "stale.sock")
      const stale = createServer()
      await new Promise<void>((resolve) => stale.listen(path, resolve))
      // Closing the server leaves the file on some platforms; make sure a file is there either way.
      await new Promise<void>((resolve) => stale.close(() => resolve()))
      writeFileSync(path, "")
      const result = await queryReaderDoctor(path)
      expect(result.kind).toBe("down")
    })

    it("is down when the connection closes before an answer", async () => {
      const path = await listen((_request, socket) => {
        socket.end()
      })
      expect(await queryReaderDoctor(path)).toEqual({
        kind: "down",
        detail: "closed without an answer",
      })
    })

    it("is down when the connection closes in the middle of a frame", async () => {
      const path = await listen((_request, socket) => {
        socket.end(encodeFrame(reply).subarray(0, 10))
      })
      expect((await queryReaderDoctor(path)).kind).toBe("down")
    })

    it("is down when nothing answers within the timeout", async () => {
      const path = await listen(() => undefined)
      expect(await queryReaderDoctor(path, 50)).toEqual({
        kind: "down",
        detail: "no answer",
      })
    })

    it("is malformed on a frame that is not JSON", async () => {
      const path = await listen((_request, socket) => {
        const body = Buffer.from("not json")
        const head = Buffer.alloc(4)
        head.writeUInt32BE(body.length)
        socket.end(Buffer.concat([head, body]))
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "malformed" })
    })

    it("is malformed on a frame that is not UTF-8", async () => {
      const path = await listen((_request, socket) => {
        const head = Buffer.alloc(4)
        head.writeUInt32BE(2)
        socket.end(Buffer.concat([head, Buffer.from([0xff, 0xfe])]))
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "malformed" })
    })

    it("is malformed when bytes follow the frame", async () => {
      const path = await listen((_request, socket) => {
        socket.end(Buffer.concat([encodeFrame(reply), Buffer.from("x")]))
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "malformed" })
    })

    it("is malformed on a declared length larger than a doctor answer can be, without waiting for it", async () => {
      const path = await listen((_request, socket) => {
        const head = Buffer.alloc(4)
        head.writeUInt32BE(10 * 1024 * 1024)
        socket.write(head)
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "malformed" })
    })

    it("is malformed when a flood arrives past the limit", async () => {
      const path = await listen((_request, socket) => {
        const head = Buffer.alloc(4)
        head.writeUInt32BE(60 * 1024)
        socket.write(head)
        socket.write(Buffer.alloc(70 * 1024, 0x61))
      })
      expect(await queryReaderDoctor(path)).toEqual({ kind: "malformed" })
    })
  }
)
