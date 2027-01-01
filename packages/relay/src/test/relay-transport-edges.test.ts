/**
 * The agent client where things go wrong: what it retries, what it gives up on
 * and what it says.
 */

import { afterEach, describe, it, vi } from "vitest"
import assert from "node:assert/strict"

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

import {
  describeFetchError,
  RelayClientTransport,
  validateRelayUrl,
  type RelayClientOptions,
} from "../relay-transport.js"

const BASE = new URL("http://127.0.0.1:1/behind/a/proxy")
const NOTE: JSONRPCMessage = {
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
}

afterEach(() => vi.restoreAllMocks())

function transport(
  answer: (url: URL, init: RequestInit) => Response | Promise<Response>,
  more: Partial<RelayClientOptions> = {}
) {
  const seen: { urls: string[]; errors: string[]; lines: string[] } = {
    urls: [],
    errors: [],
    lines: [],
  }
  const t = new RelayClientTransport({
    baseUrl: BASE,
    token: "secret-agent-token",
    maxBackoffMs: 1,
    log: (l) => seen.lines.push(l),
    fetchImpl: (async (url: URL, init: RequestInit) => {
      seen.urls.push(url.href)
      return answer(url, init)
    }) as typeof fetch,
    ...more,
  })
  t.onerror = (e) => seen.errors.push(e.message)
  return { t, seen }
}

/** A fetch that never answers until its signal aborts. */
const hang = (signal: AbortSignal) =>
  new Promise<Response>((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason as Error), {
      once: true,
    })
  )

describe("delivering a message", () => {
  it("posts under the base URL's path and tries again after a failure", async () => {
    let calls = 0
    const { t, seen } = transport(() => {
      calls++
      if (calls === 1) throw new TypeError("fetch failed")
      return new Response(null, { status: calls === 2 ? 503 : 204 })
    })
    await t.send(NOTE)
    assert.deepEqual(
      seen.urls,
      Array(3).fill("http://127.0.0.1:1/behind/a/proxy/agent/deliver")
    )
    assert.deepEqual(seen.errors, [])
  })

  it("does not retry a refused token or a body the relay will not take", async () => {
    for (const status of [401, 413]) {
      const { t, seen } = transport(() => new Response(null, { status }))
      await assert.rejects(t.send(NOTE), new RegExp(`HTTP ${status}`))
      assert.equal(seen.urls.length, 1)
      assert.deepEqual(seen.errors, [`deliver returned HTTP ${status}`])
    }
  })

  it("refuses to send anything but an answer when it is over the limit", async () => {
    const { t, seen } = transport(() => new Response(null, { status: 204 }))
    const big: JSONRPCMessage = {
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { data: "x".repeat(4 * 1024 * 1024) },
    }
    await assert.rejects(t.send(big), /body limit/)
    assert.equal(seen.urls.length, 0)
  })

  it("gives up without a word once the transport is closed", async () => {
    const { t, seen } = transport(
      (_url, init) => hang(init.signal as AbortSignal),
      { pollWaitSec: 30 }
    )
    await t.start()
    const sent = assert.rejects(t.send(NOTE))
    await t.close()
    await sent
    assert.equal(seen.urls.filter((u) => u.endsWith("deliver")).length, 1)
    assert.deepEqual(seen.lines, [])
  })
})

describe("polling", () => {
  it("passes on what is JSON-RPC, alone or in a list, and says what is not", async () => {
    const bodies = [JSON.stringify(NOTE), JSON.stringify([{ hello: 1 }, NOTE])]
    const got: JSONRPCMessage[] = []
    const { t, seen } = transport((_url, init) => {
      const body = bodies.shift()
      return body === undefined
        ? hang(init.signal as AbortSignal)
        : new Response(body, { status: 200 })
    })
    t.onmessage = (m) => got.push(m)
    let closed = 0
    t.onclose = () => closed++
    await t.start()
    await assert.rejects(t.start(), /already started/)
    await vi.waitFor(() => assert.equal(seen.urls.length, 3))
    await t.close()
    await t.close()
    assert.deepEqual(got, [NOTE, NOTE])
    assert.deepEqual(seen.errors, [
      "relay sent a message that is not JSON-RPC; ignored",
    ])
    assert.deepEqual(seen.lines, ["connected"])
    assert.equal(closed, 1)
  })

  it("says when a working connection drops, on stderr unless given a log", async () => {
    let said = ""
    vi.spyOn(process.stderr, "write").mockImplementation(
      (s) => ((said += String(s)), true)
    )
    let calls = 0
    const t = new RelayClientTransport({
      baseUrl: BASE,
      token: "secret-agent-token",
      maxBackoffMs: 1,
      fetchImpl: ((_url: URL, init: RequestInit) => {
        calls++
        if (calls === 1)
          return Promise.resolve(new Response(null, { status: 204 }))
        if (calls === 2)
          return Promise.resolve(new Response(null, { status: 502 }))
        return hang(init.signal as AbortSignal)
      }) as typeof fetch,
    })
    await t.start()
    await vi.waitFor(() => assert.equal(calls, 3))
    await t.close()
    assert.equal(
      said,
      "mcp-relay agent: connected\nmcp-relay agent: disconnected (poll returned HTTP 502); retrying\n"
    )
  })
})

describe("what a failure is called", () => {
  it("uses the cause's message when it has no code, and the name when there is no message", () => {
    assert.equal(
      describeFetchError(
        new TypeError("fetch failed", { cause: new Error("socket hang up") })
      ),
      "socket hang up"
    )
    assert.equal(
      describeFetchError(new TypeError("fetch failed", { cause: {} })),
      "fetch failed"
    )
    assert.equal(describeFetchError(new TypeError("")), "TypeError")
  })

  it("refuses a relay URL that is not one, or a scheme other than http and https", () => {
    assert.throws(() => validateRelayUrl("relay.example.com"), /not a URL/)
    assert.throws(() => validateRelayUrl("ftp://127.0.0.1"), /must be https/)
    assert.throws(
      () => validateRelayUrl("http://100.64.0.1.example.com"),
      /must be https/
    )
  })
})
