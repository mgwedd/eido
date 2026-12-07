import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import type { Server, Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A stand-in for Eido Helper's inference socket (#1064) behind a real Unix socket: it records each
// framed JSON request and answers with what `answer` says. Test code only.

export type FakeHelperRequest = Record<string, unknown>

/** A JSON value to frame, `"hang-up"` to close with no reply, `"hang"` to never answer, or raw bytes. */
export type FakeHelperAnswer =
  { json: unknown } | { raw: Buffer } | "hang-up" | "hang"

export type FakeHelper = {
  socketPath: string
  requests: FakeHelperRequest[]
  /** The `respond` requests, the only ones that carry prompt text. */
  responds: () => FakeHelperRequest[]
  /** Connections accepted, including ones that sent nothing. */
  connections: () => number
  close: () => Promise<void>
}

export function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8")
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

function readOne(socket: Socket): Promise<FakeHelperRequest | null> {
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0)
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length < 4) return
      const length = buffered.readUInt32BE(0)
      if (buffered.length < 4 + length) return
      const value: unknown = JSON.parse(
        buffered.subarray(4, 4 + length).toString("utf8")
      )
      resolve(
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value))
          : null
      )
    })
    socket.on("close", () => resolve(null))
    socket.on("error", () => resolve(null))
  })
}

export async function startFakeHelper(
  answer: (request: FakeHelperRequest) => FakeHelperAnswer
): Promise<FakeHelper> {
  // Unix socket paths are short (about 100 bytes), so the directory is a short real path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fh-")))
  const socketPath = join(dir, "s")
  const requests: FakeHelperRequest[] = []
  const open = new Set<Socket>()
  let connections = 0
  const server: Server = createServer((socket) => {
    connections += 1
    open.add(socket)
    socket.on("close", () => open.delete(socket))
    void readOne(socket).then((request) => {
      if (request === null) {
        socket.destroy()
        return
      }
      requests.push(request)
      const reply = answer(request)
      if (reply === "hang-up") socket.destroy()
      else if (reply === "hang") return
      else if ("raw" in reply) socket.end(reply.raw)
      else socket.end(framed(reply.json))
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    requests,
    responds: () => requests.filter((request) => request["op"] === "respond"),
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy()
        server.close(() => {
          rmSync(dir, { recursive: true, force: true })
          resolve()
        })
      }),
  }
}
