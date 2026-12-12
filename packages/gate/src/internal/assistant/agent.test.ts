import { describe, expect, it } from "vitest"
import { startAssistantAgent } from "./agent"
import type { JsonRpcResponse } from "./mcp"

type Call = { url: string; method: string; auth: string; body?: string }

/** A relay stand-in: answers each poll from a script, then idles until stopped. */
function relay(script: Array<() => Response>) {
  const calls: Call[] = []
  let polls = 0
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization") ?? "",
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    })
    if (url.endsWith("/agent/deliver"))
      return Promise.resolve(new Response(null, { status: 204 }))
    const next = script[polls]
    polls += 1
    if (next !== undefined) return Promise.resolve(next())
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error("aborted"))
      })
    })
  }
  return { calls, fetchImpl, polls: () => polls }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const noSleep = () => Promise.resolve()

describe("startAssistantAgent", () => {
  it("polls the loopback relay with the vault token and delivers answers", async () => {
    const fake = relay([
      () =>
        Response.json([
          { jsonrpc: "2.0", id: "r1", method: "ping" },
          { jsonrpc: "2.0", method: "notifications/initialized" },
        ]),
    ])
    const handled: unknown[] = []
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("tok-123"),
      handle: (message) => {
        handled.push(message)
        const reply: JsonRpcResponse = { jsonrpc: "2.0", id: "r1", result: {} }
        return Promise.resolve(
          typeof message === "object" && message !== null && "id" in message
            ? reply
            : undefined
        )
      },
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(fake.calls[0]).toMatchObject({
      url: "http://127.0.0.1:23927/agent/poll?wait=25",
      auth: "Bearer tok-123",
    })
    const deliver = fake.calls.find((call) =>
      call.url.endsWith("/agent/deliver")
    )
    expect(deliver).toMatchObject({ method: "POST", auth: "Bearer tok-123" })
    expect(JSON.parse(deliver?.body ?? "null")).toEqual([
      { jsonrpc: "2.0", id: "r1", result: {} },
    ])
    expect(handled).toHaveLength(2)
  })

  it("brackets an IPv6 loopback host", async () => {
    const fake = relay([])
    const agent = startAssistantAgent({
      setting: { host: "::1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(fake.calls[0]?.url).toBe("http://[::1]:23927/agent/poll?wait=25")
  })

  it("does not dial without a token and logs it once", async () => {
    const fake = relay([])
    const events: string[] = []
    let asked = 0
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => {
        asked += 1
        return Promise.resolve(undefined)
      },
      handle: () => Promise.resolve(undefined),
      log: (event) => events.push(event),
      fetch: fake.fetchImpl,
      sleep: () => (asked >= 3 ? new Promise(() => undefined) : noSleep()),
    })
    await settle()
    void agent.stop()
    expect(fake.calls).toHaveLength(0)
    expect(events).toEqual(["assistant.no_token"])
  })

  it("backs off on a refused token and on an unreachable relay", async () => {
    const fake = relay([
      () => new Response(null, { status: 401 }),
      () => {
        throw new TypeError("fetch failed")
      },
      () => new Response(null, { status: 204 }),
    ])
    const events: string[] = []
    const waits: number[] = []
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      log: (event) => events.push(event),
      fetch: fake.fetchImpl,
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })
    await settle()
    await agent.stop()
    expect(events).toEqual([
      "assistant.token_refused",
      "assistant.relay_unreachable",
      "assistant.connected",
    ])
    expect(waits).toEqual([60_000, 1000])
  })
})
