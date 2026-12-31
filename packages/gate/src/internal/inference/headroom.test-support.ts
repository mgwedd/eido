import { createServer } from "node:http"
import type { Server } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { HeadroomAddress } from "./headroom"

// A stand-in for `headroom proxy` on loopback, for tests only. It records what it receives and
// answers from a handler, so a test chooses what Headroom does without a real one running.

function portOf(server: Server): number {
  const info = server.address()
  if (info === null || typeof info === "string")
    throw new Error("the fake server has no TCP port")
  return info.port
}

export type SeenRequest = {
  method: string
  path: string
  host: string
  headers: IncomingMessage["headers"]
  body: string
}

export type Answer =
  | { status: number; body: string }
  /** Accept the request and never answer. */
  | "hang"
  /** Accept the request and break the connection. */
  | "reset"

export type FakeHeadroom = {
  address: HeadroomAddress
  seen: SeenRequest[]
  close: () => Promise<void>
}

export async function fakeHeadroom(
  handler: (request: SeenRequest) => Answer
): Promise<FakeHeadroom> {
  const seen: SeenRequest[] = []
  const hanging = new Set<ServerResponse>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const request: SeenRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        host: req.headers.host ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }
      seen.push(request)
      const answer = handler(request)
      if (answer === "hang") {
        hanging.add(res)
        return
      }
      if (answer === "reset") {
        req.socket.destroy()
        return
      }
      res.writeHead(answer.status, { "content-type": "application/json" })
      res.end(answer.body)
    })
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  )
  const port = portOf(server)
  return {
    address: { kind: "tcp", host: "127.0.0.1", port },
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of hanging) res.destroy()
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** A loopback port nothing listens on: connecting is refused. */
export async function closedPort(): Promise<HeadroomAddress> {
  const server = createServer()
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  )
  const port = portOf(server)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return { kind: "tcp", host: "127.0.0.1", port }
}
