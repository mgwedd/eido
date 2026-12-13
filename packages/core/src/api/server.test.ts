import type { CoreApiEntity, CoreApiProfileResponse } from "@eido/schemas"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { request as httpRequest } from "node:http"
import type { Server } from "node:http"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createApiHandler } from "./handler"
import { MAX_BODY_BYTES } from "./handler"
import { createApiServer } from "./server"

let server: Server
let base: string

beforeEach(async () => {
  const profile = createProfileStore(openIndex(":memory:"), {
    audit: () => Promise.resolve(),
  })
  // The allowed host carries the port, which is known only after listen.
  let handler = createApiHandler({ profile, allowedHosts: [] })
  server = createApiServer((request) => handler(request))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  handler = createApiHandler({ profile, allowedHosts: [host] })
  base = `http://${host}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

test("a write over real HTTP reaches the store and the next read sees it", async () => {
  const put = await fetch(`${base}/profile`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Test Owner",
      timezone: "Europe/Zurich",
    }),
  })
  expect(put.status).toBe(200)
  expect(put.headers.get("content-type")).toBe("application/json")
  const got = await fetch(`${base}/profile`)
  const body = (await got.json()) as CoreApiProfileResponse
  expect(body.profile?.displayName).toBe("Test Owner")
})

test("an error status and the Allow header survive the adapter", async () => {
  const res = await fetch(`${base}/profile`, { method: "DELETE" })
  expect(res.status).toBe(405)
  expect(res.headers.get("allow")).toBe("GET, PATCH")
})

test("a 204 has no body", async () => {
  const created = (await (
    await fetch(`${base}/entities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "personal", name: "N", tag: "n" }),
    })
  ).json()) as CoreApiEntity
  const res = await fetch(`${base}/entities/${created.id}`, {
    method: "DELETE",
  })
  expect([res.status, await res.text()]).toEqual([204, ""])
})

test("a body over the limit is 413 and the server keeps serving", async () => {
  const big = await fetch(`${base}/profile`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ signature: "x".repeat(MAX_BODY_BYTES) }),
  })
  expect(big.status).toBe(413)
  expect((await fetch(`${base}/profile`)).status).toBe(200)
})

test("a foreign Host header is refused at the socket", async () => {
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(
      `${base}/profile`,
      { headers: { host: "rebound.example.invalid" } },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      }
    )
    req.on("error", reject)
    req.end()
  })
  expect(status).toBe(421)
})

test("a handler that throws becomes a 500 with no cause", async () => {
  const failing = createApiServer(() =>
    Promise.reject(new Error("cause with owner@example.test"))
  )
  await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve))
  const port = (failing.address() as AddressInfo).port
  const res = await fetch(`http://127.0.0.1:${port}/profile`)
  const text = await res.text()
  await new Promise<void>((resolve) => failing.close(() => resolve()))
  expect(res.status).toBe(500)
  expect(text).not.toContain("owner@example.test")
})

test.skipIf(process.platform === "win32")(
  "an event stream reaches the caller event by event while the answer is still being written",
  async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const profile = createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    })
    const streaming = createApiServer((request) =>
      createApiHandler({
        profile,
        allowedHosts: [request.headers.get("host") ?? ""],
        ask: async (_question, caller) => {
          caller.onText?.("First words.")
          await gate
          return {
            status: "no_match",
            answer: "Done.",
            citations: [],
            coverage: {
              searched: 0,
              matched: 0,
              readInFull: 0,
              label: "read 0 of 0 matching messages in full",
            },
            facts: { matchCount: 0 },
            figures: [],
            followUps: [],
            droppedTags: [],
            possiblyTruncated: false,
          }
        },
      })(request)
    )
    await new Promise<void>((resolve) =>
      streaming.listen(0, "127.0.0.1", resolve)
    )
    const port = (streaming.address() as AddressInfo).port
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/ask`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ question: "When?" }),
      })
      expect(response.headers.get("content-type")).toBe("text/event-stream")
      const reader = response.body?.getReader()
      const decoder = new TextDecoder()
      const first = await reader?.read()
      // The first event is here while the pipeline is still held open.
      expect(decoder.decode(first?.value)).toBe(
        'event: delta\ndata: {"text":"First words."}\n\n'
      )
      release()
      let rest = ""
      for (;;) {
        const chunk = await reader?.read()
        if (chunk === undefined || chunk.done) break
        rest += decoder.decode(chunk.value)
      }
      expect(rest.startsWith("event: final\n")).toBe(true)
      expect(rest).toContain('"answer":"Done."')
    } finally {
      release()
      await new Promise<void>((resolve) => streaming.close(() => resolve()))
    }
  },
  30_000
)

describe("per-route body limit", () => {
  let capped: Server
  let port = 0
  const seen: number[] = []

  beforeEach(async () => {
    seen.length = 0
    capped = createApiServer(
      async (request) => {
        seen.push((await request.arrayBuffer()).byteLength)
        return new Response(null, { status: 204 })
      },
      undefined,
      undefined,
      (method, pathname) => (method === "POST" && pathname === "/big" ? 32 : 8)
    )
    await new Promise<void>((resolve) => capped.listen(0, "127.0.0.1", resolve))
    port = (capped.address() as AddressInfo).port
  })

  afterEach(async () => {
    capped.closeAllConnections()
    await new Promise<void>((resolve) => capped.close(() => resolve()))
  })

  const send = (
    path: string,
    headers: Record<string, string>,
    chunks: string[],
    end = true
  ): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path, method: "POST", headers },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        }
      )
      req.on("error", reject)
      for (const chunk of chunks) req.write(chunk)
      if (end) req.end()
      else req.flushHeaders()
    })

  test("takes a body up to the route's own cap", async () => {
    expect(await send("/big", {}, ["x".repeat(20)])).toBe(204)
    expect(seen).toEqual([20])
  })

  test("refuses a declared length over the cap before any of the body arrives", async () => {
    // The body is never sent: an answer proves the server did not wait to read it.
    expect(await send("/big", { "content-length": "33" }, [], false)).toBe(413)
    expect(seen).toEqual([])
  })

  test("refuses a streamed body once it runs past the cap", async () => {
    expect(
      await send("/small", { "transfer-encoding": "chunked" }, [
        "x".repeat(5),
        "y".repeat(5),
      ])
    ).toBe(413)
    expect(seen).toEqual([])
  })
})
