import { createServer } from "node:http2"
import type { Http2Server, ServerHttp2Session } from "node:http2"
import type { AddressInfo } from "node:net"

export type Seen = {
  headers: Record<string, string | string[] | undefined>
  body: string
}
export type Answer = { status: number; body?: string } | "hang"

/** A cleartext HTTP/2 server standing in for APNs: records each request, answers as told. */
export async function fakeApns(
  answer: (seen: Seen, count: number) => Answer
) {
  const requests: Seen[] = []
  const sessions = new Set<ServerHttp2Session>()
  const server: Http2Server = createServer()
  server.on("session", (session) => {
    sessions.add(session)
    session.on("close", () => sessions.delete(session))
  })
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = []
    stream.on("data", (chunk: Buffer) => chunks.push(chunk))
    stream.on("end", () => {
      const seen = { headers, body: Buffer.concat(chunks).toString("utf8") }
      requests.push(seen)
      const reply = answer(seen, requests.length)
      if (reply === "hang") return
      stream.respond({ ":status": reply.status })
      stream.end(reply.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    requests,
    sessionCount: () => sessions.size,
    url: `http://127.0.0.1:${port}`,
    dropSessions: () => {
      for (const session of sessions) session.destroy()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy()
        server.close(() => resolve())
      }),
  }
}

