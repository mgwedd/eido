import { afterEach, describe, expect, it } from "vitest"
import type { Server } from "node:http"
import type { LogFields, LogLevel } from "@eido/schemas"
import { close, createGateServer, listenTcp, type Handler } from "./http"
import { currentTrace } from "./trace"

type Logged = {
  event: string
  fields: LogFields
  level: LogLevel | undefined
  trace: string | null
}

let server: Server | undefined

afterEach(async () => {
  if (server !== undefined) await close(server)
  server = undefined
})

async function serve(
  handler: Handler
): Promise<{ url: string; logged: Logged[] }> {
  const logged: Logged[] = []
  let tick = 100
  server = createGateServer(
    "test",
    handler,
    (event, fields = {}, level) =>
      logged.push({ event, fields, level, trace: currentTrace() }),
    () => (tick += 7)
  )
  const port = await listenTcp(server, "127.0.0.1", 0)
  return { url: `http://127.0.0.1:${String(port)}`, logged }
}

describe("createGateServer logging", () => {
  it("logs start and end under the caller's trace and echoes it", async () => {
    const { url, logged } = await serve(() => {
      expect(currentTrace()).toBe("trace0123456789")
      return { status: 204, body: null }
    })
    const response = await fetch(`${url}/intents/abc?token=secret`, {
      headers: { "x-eido-trace": "trace0123456789" },
    })
    expect(response.headers.get("x-eido-trace")).toBe("trace0123456789")
    expect(logged).toEqual([
      {
        event: "request.start",
        fields: { listener: "test", method: "GET", route: "/intents/abc" },
        level: "debug",
        trace: "trace0123456789",
      },
      {
        event: "request.end",
        fields: {
          listener: "test",
          method: "GET",
          route: "/intents/abc",
          status: 204,
          ms: 7,
        },
        level: undefined,
        trace: "trace0123456789",
      },
    ])
  })

  it("logs a failed handler with route, status, reason and error, under a new trace", async () => {
    const { url, logged } = await serve(() => {
      throw Object.assign(new RangeError("bad for a@example.test"), {
        code: "E_RANGE",
      })
    })
    const response = await fetch(`${url}/approvals`, { method: "POST" })
    expect(response.status).toBe(500)
    const minted = response.headers.get("x-eido-trace")
    expect(minted).toMatch(/^[0-9a-f]{16}$/)
    const failed = logged.find((entry) => entry.event === "request.failed")
    expect(failed).toEqual({
      event: "request.failed",
      fields: {
        listener: "test",
        method: "POST",
        route: "/approvals",
        status: 500,
        reason: "handler_threw",
        error: "RangeError",
        msg: "bad for [redacted-email]",
        errorCode: "E_RANGE",
      },
      level: undefined,
      trace: minted,
    })
  })
})

describe("createGateServer request.closed", () => {
  it("aborts when the client drops the request before the reply, not after a sent reply", async () => {
    const signals: AbortSignal[] = []
    let reached: () => void = () => undefined
    const arrived = new Promise<void>((resolve) => (reached = resolve))
    const { url } = await serve(async (request) => {
      const closed = request.closed
      if (closed === undefined) throw new Error("no closed signal")
      signals.push(closed)
      if (request.path === "/quick") return { status: 204, body: null }
      reached()
      await new Promise((resolve) =>
        closed.addEventListener("abort", resolve, { once: true })
      )
      return { status: 204, body: null }
    })
    await fetch(`${url}/quick`)
    const client = new AbortController()
    const dropped = fetch(`${url}/slow`, { signal: client.signal }).catch(
      () => "dropped"
    )
    await arrived
    client.abort()
    expect(await dropped).toBe("dropped")
    await expect
      .poll(() => signals.map((signal) => signal.aborted))
      .toEqual([false, true])
  })
})
