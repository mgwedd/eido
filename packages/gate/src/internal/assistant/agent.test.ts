import { createServer } from "node:http"
import type { RequestListener } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import { startAssistantAgent } from "./agent"
import { UNFINISHED_CALL, type JsonRpcResponse } from "./mcp"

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
    const deliver = fake.calls.find(
      (call) =>
        call.url.endsWith("/agent/deliver") && call.body?.includes('"r1"')
    )
    expect(deliver).toMatchObject({ method: "POST", auth: "Bearer tok-123" })
    expect(JSON.parse(deliver?.body ?? "null")).toEqual([
      { jsonrpc: "2.0", id: "r1", result: {} },
    ])
    expect(handled).toHaveLength(2)
  })

  it("follows no redirect, so the token and the answers reach the relay's address alone", async () => {
    const listen = (handler: RequestListener) =>
      new Promise<{ port: number; close: () => void }>((resolve, reject) => {
        const server = createServer(handler)
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          if (address === null || typeof address === "string")
            reject(new Error("no port"))
          else
            resolve({
              port: address.port,
              close: () => {
                server.closeAllConnections()
                server.close()
              },
            })
        })
      })
    const elsewhere: string[] = []
    const other = await listen((request, response) => {
      elsewhere.push(`${request.method ?? ""} ${request.url ?? ""}`)
      response.end("[]")
    })
    const asked: string[] = []
    const relayed = await listen((request, response) => {
      asked.push((request.url ?? "").split("?", 1)[0] ?? "")
      request.resume()
      if (asked.length === 1)
        response
          .setHeader("content-type", "application/json")
          .end(JSON.stringify([{ jsonrpc: "2.0", id: "r1", method: "ping" }]))
      // A 307 repeats the method and the body, so an answer would go along with it.
      else
        response
          .writeHead(307, { location: `http://127.0.0.1:${other.port}/x` })
          .end()
    })
    const states: string[] = []
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: relayed.port },
      token: () => Promise.resolve("tok-123"),
      handle: () =>
        Promise.resolve({ jsonrpc: "2.0", id: "r1", result: { held: "x" } }),
      log: (event) => {
        states.push(event)
      },
      sleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
    })
    try {
      await expect
        .poll(() => [
          asked.includes("/agent/deliver"),
          states.includes("assistant.relay_unreachable"),
          states.includes("assistant.deliver_failed"),
        ])
        .toEqual([true, true, true])
    } finally {
      await agent.stop()
      relayed.close()
      other.close()
    }
    expect(elsewhere).toEqual([])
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

  it("says how the link stands and when the assistant last asked", async () => {
    const fake = relay([
      () => new Response(null, { status: 401 }),
      () => new Response(null, { status: 204 }),
      () => Response.json([{ jsonrpc: "2.0", id: "r1", method: "tools/call" }]),
    ])
    const seen: unknown[] = []
    let clock = 5_000
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: async () => {
        await settle()
        seen.push(agent.status())
        clock += 1_000
        return "t"
      },
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
      lastCallAt: 1_000,
      now: () => clock,
    })
    expect(agent.status()).toEqual({ state: "starting", lastCallAt: 1_000 })
    await vi.waitFor(() => {
      expect(fake.polls()).toBe(4)
    })
    await agent.stop()
    expect(seen).toContainEqual({ state: "token_refused", lastCallAt: 1_000 })
    // A poll that brings nothing is not the assistant asking for something.
    expect(seen).toContainEqual({ state: "connected", lastCallAt: 1_000 })
    const last = agent.status()
    expect(last.state).toBe("connected")
    expect(last.lastCallAt).toBeGreaterThan(5_000)
  })

  it("logs an unreadable token by its error code and a non-Error as unknown", async () => {
    const events: Array<[string, unknown]> = []
    let asked = 0
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => {
        asked += 1
        if (asked === 1)
          return Promise.reject(
            new Error("locked", { cause: { code: "ERR_KEYCHAIN_LOCKED" } })
          )
        if (asked === 2) return Promise.reject(new Error("plain"))
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
        return Promise.reject("odd")
      },
      handle: () => Promise.resolve(undefined),
      log: (event, fields) => events.push([event, fields]),
      fetch: relay([]).fetchImpl,
      sleep: () => (asked >= 3 ? new Promise(() => undefined) : noSleep()),
    })
    await settle()
    void agent.stop()
    expect(events).toEqual([
      ["assistant.token_unreadable", { reason: "ERR_KEYCHAIN_LOCKED" }],
    ])
  })

  it("treats an odd status or a body that is not a list as unreachable", async () => {
    const fake = relay([
      () => new Response(null, { status: 502 }),
      () => Response.json({ not: "a list" }),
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
    // A 200 counts as connected before its body is read, so a bad body resets the wait.
    expect(events).toEqual([
      "assistant.relay_unreachable",
      "assistant.connected",
      "assistant.relay_unreachable",
      "assistant.connected",
    ])
    expect(waits).toEqual([1000, 1000])
  })

  it("logs a refused delivery and a failed answer without their bodies", async () => {
    const events: Array<[string, unknown]> = []
    const fake = relay([
      () => Response.json([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      () => Response.json([{ jsonrpc: "2.0", id: 2, method: "boom" }]),
    ])
    const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      if (url.endsWith("/agent/deliver"))
        return Promise.resolve(new Response(null, { status: 410 }))
      return fake.fetchImpl(input, init)
    }
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "method" in message &&
          message.method === "boom"
        )
          return Promise.reject(new TypeError("secret body text"))
        return Promise.resolve({ jsonrpc: "2.0", id: 1, result: {} })
      },
      log: (event, fields) => events.push([event, fields]),
      fetch: fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(events).toContainEqual([
      "assistant.deliver_failed",
      { status: "410" },
    ])
    expect(events).toContainEqual([
      "assistant.answer_failed",
      { reason: "TypeError" },
    ])
    expect(JSON.stringify(events)).not.toContain("secret body text")
  })

  const delivered = (calls: Call[]): unknown[] =>
    calls
      .filter(
        (call) =>
          call.url.endsWith("/agent/deliver") &&
          !call.body?.includes("list_changed")
      )
      .map((call): unknown => JSON.parse(call.body ?? "null"))

  it("delivers a fast reply while a slow call in the same batch still runs", async () => {
    const fake = relay([
      () =>
        Response.json([
          { jsonrpc: "2.0", id: "slow", method: "tools/call" },
          { jsonrpc: "2.0", id: "fast", method: "ping" },
        ]),
    ])
    let finish = () => {}
    const slow = new Promise<void>((resolve) => {
      finish = resolve
    })
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: async (message) => {
        const id = JSON.stringify(message).includes('"slow"') ? "slow" : "fast"
        if (id === "slow") await slow
        return { jsonrpc: "2.0", id, result: {} }
      },
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    expect(delivered(fake.calls)).toEqual([
      [{ jsonrpc: "2.0", id: "fast", result: {} }],
    ])
    finish()
    await settle()
    await agent.stop()
    expect(delivered(fake.calls)[1]).toEqual([
      { jsonrpc: "2.0", id: "slow", result: {} },
    ])
  })

  it("answers a thrown handler with an error for that id only", async () => {
    const fake = relay([
      () =>
        Response.json([
          { jsonrpc: "2.0", id: 7, method: "boom" },
          { jsonrpc: "2.0", method: "boom" },
          { jsonrpc: "2.0", id: 8, method: "ping" },
        ]),
    ])
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: (message) =>
        JSON.stringify(message).includes("boom")
          ? Promise.reject(new TypeError("secret body text"))
          : Promise.resolve({ jsonrpc: "2.0", id: 8, result: {} }),
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    const replies = delivered(fake.calls)
    expect(replies).toHaveLength(2)
    expect(replies).toEqual(
      expect.arrayContaining([
        [
          {
            jsonrpc: "2.0",
            id: 7,
            error: { code: -32603, message: UNFINISHED_CALL },
          },
        ],
        [{ jsonrpc: "2.0", id: 8, result: {} }],
      ])
    )
  })

  it("caps the wait for an unreachable relay below the gateway's grace", async () => {
    const down = () => {
      throw new TypeError("fetch failed")
    }
    const waits: number[] = []
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: relay([down, down, down, down, down]).fetchImpl,
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })
    await settle()
    await agent.stop()
    expect(waits).toEqual([1000, 2000, 4000, 5000, 5000])
  })

  it("retries the tool list announcement until the relay accepts one", async () => {
    const empty = () => new Response(null, { status: 204 })
    const fake = relay([empty, empty, empty, empty, empty])
    let announcements = 0
    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = typeof input === "string" ? input : ""
      if (url.endsWith("/agent/deliver")) {
        announcements += 1
        if (announcements === 1) throw new TypeError("fetch failed")
        return new Response(null, { status: announcements === 2 ? 503 : 204 })
      }
      // A real poll takes time: the delivery settles before the next one.
      await new Promise((resolve) => setTimeout(resolve, 1))
      return fake.fetchImpl(input, init)
    }
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: fetchImpl,
      sleep: noSleep,
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    await agent.stop()
    expect(fake.polls()).toBeGreaterThan(5)
    expect(announcements).toBe(3)
  })

  it("tells the relay once per connection that its tool list may have changed", async () => {
    const fake = relay([
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
      () => {
        throw new TypeError("fetch failed")
      },
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    ])
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("tok-123"),
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    const announcements = fake.calls.filter((call) =>
      call.url.endsWith("/agent/deliver")
    )
    // Once after the gate starts, and once more after the relay was out of reach.
    expect(announcements).toHaveLength(2)
    for (const call of announcements) {
      expect(call).toMatchObject({ method: "POST", auth: "Bearer tok-123" })
      expect(JSON.parse(call.body ?? "null")).toEqual([
        { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
      ])
    }
  })

  it("tells the relay again when the tools on offer change, without a new connection", async () => {
    const fake = relay([
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    ])
    let tools = "a"
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("tok-123"),
      handle: () => Promise.resolve(undefined),
      toolsFingerprint: () => {
        const now = tools
        // The rules change after the second poll.
        if (fake.polls() >= 2) tools = "b"
        return now
      },
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    const announcements = fake.calls.filter((call) =>
      call.url.endsWith("/agent/deliver")
    )
    // Once at the start, and once when the list changed.
    expect(announcements).toHaveLength(2)
  })

  it("keeps the last announcement when the tool list cannot be read", async () => {
    const fake = relay([
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    ])
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      toolsFingerprint: () => {
        // Readable once, then unreadable: the gap is not a change.
        if (fake.polls() >= 2) throw new Error("control state unverified")
        return "a"
      },
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(
      fake.calls.filter((call) => call.url.endsWith("/agent/deliver"))
    ).toHaveLength(1)
  })

  it("logs a failed announcement by its reason alone", async () => {
    const events: Array<[string, unknown]> = []
    const fake = relay([() => new Response(null, { status: 204 })])
    const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : ""
      if (url.endsWith("/agent/deliver"))
        return Promise.reject(new TypeError("fetch failed"))
      return fake.fetchImpl(input, init)
    }
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => Promise.resolve(undefined),
      log: (event, fields) => events.push([event, fields]),
      fetch: fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(events).toContainEqual([
      "assistant.announce_failed",
      { reason: "TypeError" },
    ])
  })

  it("stops while it waits, with the real timer", async () => {
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve(undefined),
      handle: () => Promise.resolve(undefined),
      log: () => undefined,
      fetch: relay([]).fetchImpl,
    })
    await settle()
    const started = Date.now()
    await agent.stop()
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it("says when the relay answers and when it stops, once for each, and not because it stops itself", async () => {
    const down = () => {
      throw new TypeError("fetch failed")
    }
    const quiet = () => new Response(null, { status: 204 })
    const refused = () => new Response(null, { status: 401 })
    // A relay that refuses the token was reached, but no call gets through: nothing changes.
    const fake = relay([
      down,
      down,
      refused,
      quiet,
      quiet,
      down,
      refused,
      quiet,
    ])
    const links: boolean[] = []
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("tok-123"),
      handle: () => Promise.resolve(undefined),
      onLink: (up) => links.push(up),
      log: () => undefined,
      fetch: fake.fetchImpl,
      sleep: noSleep,
    })
    await settle()
    await agent.stop()
    expect(links).toEqual([false, true, false, true])
  }, 30_000)
})

describe("an answer the relay did not take", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const ANSWER = "Water the plants"
  const status = (code: number) => () => new Response(null, { status: code })
  const refusedConnection = () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })
  }

  /** One tools/call, and a relay that meets each post of its answer with the next of `outcomes`. */
  function oneCall(
    outcomes: Array<() => Response>,
    options: { sleep?: (ms: number) => Promise<void>; run?: () => void } = {}
  ) {
    const fake = relay([
      () => Response.json([{ jsonrpc: "2.0", id: "r1", method: "tools/call" }]),
    ])
    const posts: string[] = []
    const events: Array<[string, unknown]> = []
    const seen = { runs: 0 }
    const agent = startAssistantAgent({
      setting: { host: "127.0.0.1", port: 23927 },
      token: () => Promise.resolve("t"),
      handle: () => {
        seen.runs += 1
        options.run?.()
        return Promise.resolve({
          jsonrpc: "2.0",
          id: "r1",
          result: { title: ANSWER },
        })
      },
      log: (event, fields) => events.push([event, fields]),
      fetch: async (input, init) => {
        if (typeof init?.body !== "string" || !init.body.includes('"r1"'))
          return fake.fetchImpl(input, init)
        posts.push(init.body)
        const outcome = outcomes[posts.length - 1]
        if (outcome === undefined) throw new Error("one post too many")
        return Promise.resolve(outcome())
      },
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    })
    return { agent, posts, events, seen }
  }

  it.each([
    ["the connection was refused", refusedConnection],
    [
      "the post timed out",
      () => {
        throw new DOMException("too slow", "TimeoutError")
      },
    ],
    ["the relay failed", status(503)],
    ["the relay was busy", status(429)],
  ])("is posted again, unchanged, when %s", async (_, hiccup) => {
    const waits: number[] = []
    const call = oneCall([hiccup, status(204)], {
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })
    await settle()
    await call.agent.stop()
    expect(call.posts).toHaveLength(2)
    expect(call.posts[1]).toBe(call.posts[0])
    expect(call.seen.runs).toBe(1)
    expect(waits).toEqual([250])
    expect(call.events).toEqual([["assistant.connected", {}]])
  })

  it.each([400, 401, 404, 413])(
    "is posted once when the relay refuses it with %i",
    async (code) => {
      const call = oneCall([status(code)], { sleep: noSleep })
      await settle()
      await call.agent.stop()
      expect(call.posts).toHaveLength(1)
      expect(call.events).toContainEqual([
        "assistant.deliver_failed",
        { status: String(code) },
      ])
    }
  )

  it("is given up after three posts, with one log line that holds none of it", async () => {
    const waits: number[] = []
    const call = oneCall([status(502), status(502), refusedConnection], {
      sleep: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })
    await settle()
    await call.agent.stop()
    expect(call.posts).toHaveLength(3)
    expect(call.seen.runs).toBe(1)
    expect(waits).toEqual([250, 500])
    expect(call.events).toEqual([
      ["assistant.connected", {}],
      ["assistant.deliver_failed", { reason: "ECONNREFUSED" }],
    ])
  })

  it.each([
    [59_700, 2],
    [59_750, 1],
  ])(
    "is not posted again once the relay has stopped waiting: a call of %i ms gets %i",
    async (ran, posts) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      const call = oneCall([status(503), status(204)], {
        sleep: noSleep,
        run: () => vi.setSystemTime(Date.now() + ran),
      })
      await settle()
      await call.agent.stop()
      expect(call.posts).toHaveLength(posts)
    }
  )

  it("is dropped at once, without a word, when the gate stops during the wait", async () => {
    vi.useFakeTimers()
    const call = oneCall([status(503), status(204)])
    await vi.advanceTimersByTimeAsync(249)
    expect(call.posts).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    await call.agent.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(call.posts).toHaveLength(1)
    expect(call.events).toEqual([["assistant.connected", {}]])
  })
})
