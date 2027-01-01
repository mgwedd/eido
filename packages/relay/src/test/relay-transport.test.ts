/* eslint-disable @typescript-eslint/require-await -- stand-ins for async interfaces */
import { describe, it, vi } from "vitest"
import assert from "node:assert/strict"

import {
  parseListen,
  parsePublicUrl,
  parseRedirectUris,
} from "../relay/config.js"
import {
  describeFetchError,
  RelayClientTransport,
  validateRelayUrl,
} from "../relay-transport.js"

describe("relay URL validation on the Mac", () => {
  it("accepts https anywhere", () => {
    assert.equal(
      validateRelayUrl("https://relay.example.com/").host,
      "relay.example.com"
    )
  })

  it("accepts http only to loopback or a tailnet address", () => {
    validateRelayUrl("http://127.0.0.1:8788")
    validateRelayUrl("http://100.101.102.103:8788")
    validateRelayUrl("http://[fd7a:115c:a1e0::1]:8788")
    assert.throws(
      () => validateRelayUrl("http://relay.example.com:8788"),
      /https/
    )
    assert.throws(() => validateRelayUrl("http://100.128.0.1:8788"), /https/)
    assert.throws(() => validateRelayUrl("http://192.168.1.10:8788"), /https/)
  })

  it("refuses credentials, queries and fragments in the URL", () => {
    assert.throws(
      () => validateRelayUrl("https://user:password@relay.example.com"),
      /credentials/
    )
    assert.throws(
      () => validateRelayUrl("https://relay.example.com/?token=x"),
      /query/
    )
  })
})

describe("relay config", () => {
  it("refuses wildcard binds and hostnames", () => {
    assert.throws(() => parseListen("0.0.0.0:8787", "x"), /every interface/)
    assert.throws(() => parseListen("[::]:8787", "x"), /every interface/)
    assert.throws(() => parseListen("example.com:8787", "x"), /IP address/)
    assert.deepEqual(parseListen("127.0.0.1:8787", "x"), {
      host: "127.0.0.1",
      port: 8787,
    })
    assert.deepEqual(parseListen("[::1]:8787", "x"), {
      host: "::1",
      port: 8787,
    })
  })

  it("requires an https public origin with no path", () => {
    assert.equal(
      parsePublicUrl("https://things.example.com").origin,
      "https://things.example.com"
    )
    assert.throws(() => parsePublicUrl("http://things.example.com"), /https/)
    assert.throws(
      () => parsePublicUrl("https://things.example.com/mcp"),
      /bare origin/
    )
  })

  it("defaults the redirect allowlist to Claude's callbacks and refuses non-https", () => {
    assert.deepEqual(parseRedirectUris(undefined), [
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
    ])
    assert.throws(() => parseRedirectUris("http://evil.example/cb"), /https/)
  })
})

describe("relay connection logging on the Mac", () => {
  it("names the network cause of a failed fetch", () => {
    const err = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:23917"), {
        code: "ECONNREFUSED",
      }),
    })
    assert.equal(describeFetchError(err), "ECONNREFUSED")
    assert.equal(
      describeFetchError(
        new Error("poll returned HTTP 401 (agent token rejected)")
      ),
      "poll returned HTTP 401 (agent token rejected)"
    )
    assert.equal(describeFetchError("nope"), "unknown error")
  })

  it("says why it cannot connect, once per reason, then that it connected", async () => {
    const lines: string[] = []
    let calls = 0
    const refused = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
      })
    let release: () => void = () => undefined
    const done = new Promise<void>((r) => (release = r))
    const fetchImpl = (async () => {
      calls++
      if (calls <= 3) throw refused()
      if (calls === 4) return new Response(null, { status: 401 })
      release()
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const t = new RelayClientTransport({
      baseUrl: new URL("http://127.0.0.1:1"),
      token: "secret-agent-token",
      maxBackoffMs: 2,
      unauthorizedRetryMs: 2,
      fetchImpl,
      log: (l) => lines.push(l),
    })
    await t.start()
    await done
    await t.close()
    assert.deepEqual(lines, [
      "cannot reach the relay (ECONNREFUSED); retrying",
      "ERROR: the relay refused this agent's token (HTTP 401). Give the relay this token's SHA-256 (install.sh --instance <name> --agent-token-hash <hash>); next try in 0 s",
      "connected",
    ])
    assert.ok(lines.every((l) => !l.includes("secret-agent-token")))
  })
})

describe("relay client resilience", () => {
  const BASE = new URL("http://127.0.0.1:1")
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  /** A fetch that never answers until its signal aborts. */
  const hang = (signal: AbortSignal) =>
    new Promise<Response>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason as Error), {
        once: true,
      })
    )

  it("abandons a poll the relay never answers and polls again", async () => {
    let polls = 0
    const t = new RelayClientTransport({
      baseUrl: BASE,
      token: "t",
      pollWaitSec: 0,
      pollGraceMs: 30,
      maxBackoffMs: 2,
      log: () => undefined,
      fetchImpl: ((_url: URL, init: RequestInit) => (
        polls++,
        hang(init.signal as AbortSignal)
      )) as typeof fetch,
    })
    await t.start()
    await wait(200)
    await t.close()
    assert.ok(polls >= 2, `polled ${polls} times`)
  })

  it("by default never waits more than 5 s between tries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    try {
      let polls = 0
      const t = new RelayClientTransport({
        baseUrl: BASE,
        token: "t",
        log: () => undefined,
        fetchImpl: async () => {
          polls++
          throw new TypeError("fetch failed")
        },
      })
      await t.start()
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setImmediate(r))
        vi.advanceTimersByTime(5000)
      }
      await new Promise((r) => setImmediate(r))
      assert.equal(polls, 21)
      await t.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves a long gap after the relay refuses its token", async () => {
    let polls = 0
    const t = new RelayClientTransport({
      baseUrl: BASE,
      token: "t",
      maxBackoffMs: 1,
      log: () => undefined,
      fetchImpl: async () => (polls++, new Response(null, { status: 401 })),
    })
    await t.start()
    await wait(100)
    await t.close()
    assert.equal(polls, 1)
  })

  function sender(status: number): {
    t: RelayClientTransport
    bodies: string[]
    lines: string[]
  } {
    const bodies: string[] = []
    const lines: string[] = []
    const t = new RelayClientTransport({
      baseUrl: BASE,
      token: "secret-agent-token",
      log: (l) => lines.push(l),
      fetchImpl: (async (_url: URL, init: RequestInit) => {
        bodies.push(init.body as string)
        return new Response(null, { status })
      }) as typeof fetch,
    })
    return { t, bodies, lines }
  }

  it("logs a reply it had to give up on, without its contents", async () => {
    const { t, lines } = sender(500)
    await assert.rejects(
      t.send({ jsonrpc: "2.0", id: "r1", result: { note: "private words" } })
    )
    assert.deepEqual(lines, [
      "could not deliver a message to the relay (deliver returned HTTP 500); dropped",
    ])
  })

  it("answers with a small error when the reply is over the relay's limit", async () => {
    const { t, bodies, lines } = sender(204)
    await t.send({
      jsonrpc: "2.0",
      id: "r1",
      result: { text: "x".repeat(4 * 1024 * 1024) },
    })
    assert.equal(bodies.length, 1)
    const [sent] = JSON.parse(bodies[0] ?? "[]") as {
      id: string
      error: { code: number; message: string }
    }[]
    assert.equal(sent?.id, "r1")
    assert.equal(sent?.error.code, -32003)
    assert.match(sent?.error.message ?? "", /4 MB limit/)
    assert.equal(lines.length, 1)
  })
})
