import { createIntentClient } from "@eido/gate"
import type { LogFields, LogLevel } from "@eido/schemas"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createApiServer } from "./server"

type Logged = { event: string; fields: LogFields; level?: LogLevel }

const servers: Server[] = []
let dir: string | undefined

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve()))
      )
  )
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

async function listen(server: Server, at: string | number): Promise<void> {
  servers.push(server)
  await new Promise<void>((resolve) =>
    typeof at === "string"
      ? server.listen(at, resolve)
      : server.listen(at, "127.0.0.1", resolve)
  )
}

/** A gate stand-in on a Unix socket that records the trace header of each call it gets. */
async function fakeGate(): Promise<{ socketPath: string; traces: unknown[] }> {
  dir = mkdtempSync(join(tmpdir(), "eido-trace-"))
  const socketPath = join(dir, "gate.sock")
  const traces: unknown[] = []
  const gate = createServer((request, response) => {
    traces.push(request.headers["x-eido-trace"])
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ intents: [] }))
  })
  await listen(gate, socketPath)
  return { socketPath, traces }
}

async function serveCore(
  handler: Parameters<typeof createApiServer>[0]
): Promise<{ url: string; logged: Logged[] }> {
  const logged: Logged[] = []
  let tick = 0
  const server = createApiServer(
    handler,
    (event, fields = {}, level) =>
      logged.push({ event, fields, ...(level ? { level } : {}) }),
    () => (tick += 5)
  )
  await listen(server, 0)
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, logged }
}

describe("core's API server and the trace id", () => {
  it("runs the request under the caller's trace and sends it on to the gate", async () => {
    const gate = await fakeGate()
    const client = createIntentClient({ socketPath: gate.socketPath })
    const core = await serveCore(async () => {
      const pending = await client.listPending()
      return Response.json({ pending: pending.length })
    })
    const response = await fetch(`${core.url}/today?x=1`, {
      headers: { "x-eido-trace": "webtrace0001" },
    })
    expect(await response.json()).toEqual({ pending: 0 })
    expect(response.headers.get("x-eido-trace")).toBe("webtrace0001")
    expect(gate.traces).toEqual(["webtrace0001"])
    expect(core.logged).toEqual([
      {
        event: "request.start",
        fields: { method: "GET", route: "/today" },
        level: "debug",
      },
      {
        event: "request.end",
        fields: { method: "GET", route: "/today", status: 200, ms: 5 },
      },
    ])
  })

  it("mints a trace for a request without one and logs a failure with its error name", async () => {
    const gate = await fakeGate()
    const client = createIntentClient({ socketPath: gate.socketPath })
    const core = await serveCore(async () => {
      await client.listPending()
      throw new TypeError("bad input from owner@example.test")
    })
    const response = await fetch(`${core.url}/ask`, { method: "POST" })
    expect(response.status).toBe(500)
    const minted = response.headers.get("x-eido-trace")
    expect(minted).toMatch(/^[0-9a-f]{16}$/)
    expect(gate.traces).toEqual([minted])
    expect(core.logged.slice(1)).toEqual([
      {
        event: "request.failed",
        fields: {
          method: "POST",
          route: "/ask",
          status: 500,
          reason: "handler_threw",
          error: "TypeError",
          msg: "bad input from [redacted-email]",
        },
      },
      {
        event: "request.end",
        fields: { method: "POST", route: "/ask", status: 500, ms: 5 },
      },
    ])
  })
})
