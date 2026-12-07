import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  HeadroomTimeout,
  HeadroomUnreachable,
  MAX_RETRIEVALS,
  headroomAddress,
  headroomExchange,
  resolveMarkers,
} from "./headroom"
import { socketAddress } from "../test-fixtures"
import { closedPort, fakeHeadroom } from "./headroom.test-support"
import type { FakeHeadroom } from "./headroom.test-support"

describe("headroomAddress", () => {
  it("defaults to headroom proxy's own address", () => {
    expect(headroomAddress({})).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 8787,
    })
  })

  it("reads a loopback URL with a port", () => {
    expect(
      headroomAddress({ EIDO_HEADROOM_URL: "http://127.0.0.1:9100" })
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 9100 })
  })

  it("reads an IPv6 loopback URL", () => {
    expect(
      headroomAddress({ EIDO_HEADROOM_URL: "http://[::1]:9100/" })
    ).toEqual({ kind: "tcp", host: "::1", port: 9100 })
  })

  it("reads an absolute Unix socket path", () => {
    expect(
      headroomAddress({ EIDO_HEADROOM_SOCKET: "/var/run/headroom.sock" })
    ).toEqual({ kind: "unix", socketPath: "/var/run/headroom.sock" })
  })

  it.each([
    ["a host that is not loopback", "http://192.0.2.10:8787"],
    ["a name that resolves elsewhere", "http://headroom.example.invalid:8787"],
    ["https", "https://127.0.0.1:8787"],
    ["a path", "http://127.0.0.1:8787/v1"],
    ["a query", "http://127.0.0.1:8787/?a=b"],
    ["credentials", "http://user:password@127.0.0.1:8787"],
    ["text that is not a URL", "not a url"],
  ])("refuses %s, so the key never leaves the host", (_name, url) => {
    expect(() => headroomAddress({ EIDO_HEADROOM_URL: url })).toThrow(
      /loopback only/
    )
  })

  it("refuses a relative socket path", () => {
    expect(() =>
      headroomAddress({ EIDO_HEADROOM_SOCKET: "headroom.sock" })
    ).toThrow(/absolute path/)
  })

  it("refuses both a URL and a socket", () => {
    expect(() =>
      headroomAddress({
        EIDO_HEADROOM_URL: "http://127.0.0.1:8787",
        EIDO_HEADROOM_SOCKET: "/var/run/headroom.sock",
      })
    ).toThrow(/alternatives/)
  })

  it("treats an empty variable as unset", () => {
    expect(
      headroomAddress({ EIDO_HEADROOM_URL: "", EIDO_HEADROOM_SOCKET: "" })
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 8787 })
  })
})

const open: FakeHeadroom[] = []
const sockets: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()))
  await Promise.all(
    sockets.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        })
    )
  )
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

async function fake(
  handler: Parameters<typeof fakeHeadroom>[0]
): Promise<FakeHeadroom> {
  const server = await fakeHeadroom(handler)
  open.push(server)
  return server
}

describe("headroomExchange", () => {
  it("sends the method, path, headers and body, with a loopback Host", async () => {
    const server = await fake(() => ({ status: 201, body: "lorem-answer" }))
    const result = await headroomExchange(server.address, {
      method: "POST",
      path: "/v1/messages",
      headers: { "x-test": "lorem" },
      body: "lorem-body-é",
      timeoutMs: 5000,
    })
    expect(result).toEqual({ status: 201, text: "lorem-answer" })
    expect(server.seen).toHaveLength(1)
    expect(server.seen[0]).toMatchObject({
      method: "POST",
      path: "/v1/messages",
      body: "lorem-body-é",
    })
    expect(server.seen[0]?.headers["x-test"]).toBe("lorem")
    expect(server.seen[0]?.headers["content-length"]).toBe("13")
    expect(server.seen[0]?.host).toBe(
      `127.0.0.1:${server.address.kind === "tcp" ? server.address.port : 0}`
    )
  })

  it("reaches a Unix socket and names the host localhost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-hr-"))
    dirs.push(dir)
    const socketPath = socketAddress(dir, "h.sock")
    const hosts: string[] = []
    const server = createServer((req, res) => {
      hosts.push(req.headers.host ?? "")
      res.end("over-socket")
    })
    sockets.push(server)
    await new Promise<void>((resolve) =>
      server.listen(socketPath, () => resolve())
    )
    const result = await headroomExchange(
      { kind: "unix", socketPath },
      { method: "GET", path: "/health", timeoutMs: 5000 }
    )
    expect(result).toEqual({ status: 200, text: "over-socket" })
    expect(hosts).toEqual(["localhost"])
  }, 30_000)

  it("reports a refused connection as unreachable", async () => {
    await expect(
      headroomExchange(await closedPort(), {
        method: "GET",
        path: "/",
        timeoutMs: 5000,
      })
    ).rejects.toBeInstanceOf(HeadroomUnreachable)
  }, 30_000)

  it("reports a missing socket as unreachable", async () => {
    await expect(
      headroomExchange(
        { kind: "unix", socketPath: join(tmpdir(), "eido-no-such.sock") },
        { method: "GET", path: "/", timeoutMs: 5000 }
      )
    ).rejects.toBeInstanceOf(HeadroomUnreachable)
  }, 30_000)

  it("reports a request Headroom took and never answered as a timeout", async () => {
    const server = await fake(() => "hang")
    await expect(
      headroomExchange(server.address, {
        method: "GET",
        path: "/",
        timeoutMs: 200,
      })
    ).rejects.toBeInstanceOf(HeadroomTimeout)
  }, 30_000)

  it("cuts off a reply larger than 2 MiB and reports it as unreachable", async () => {
    const server = await fake(() => ({
      status: 200,
      body: "x".repeat(2 * 1024 * 1024 + 1),
    }))
    await expect(
      headroomExchange(server.address, {
        method: "GET",
        path: "/",
        timeoutMs: 5000,
      })
    ).rejects.toBeInstanceOf(HeadroomUnreachable)
  }, 30_000)

  it("returns an error status as a result, not an exception", async () => {
    const server = await fake(() => ({ status: 500, body: "nope" }))
    await expect(
      headroomExchange(server.address, {
        method: "GET",
        path: "/",
        timeoutMs: 5000,
      })
    ).resolves.toEqual({ status: 500, text: "nope" })
  }, 30_000)
})

describe("resolveMarkers", () => {
  const HASH = "0123456789abcdef01234567"
  const OTHER = "fedcba9876543210fedcba98"
  const ORIGINAL = "lorem-original-alpha-1"
  const SENT = [`system text`, `before ${ORIGINAL} after`]

  const retrieval =
    (originals: Record<string, string>) =>
    (request: { path: string }): { status: number; body: string } => {
      const hash = request.path.replace("/v1/retrieve/", "")
      const original = originals[hash]
      return original === undefined
        ? { status: 404, body: "{}" }
        : { status: 200, body: JSON.stringify({ original_content: original }) }
    }

  it("leaves text without a marker as it is, with no request", async () => {
    const server = await fake(retrieval({}))
    expect(
      await resolveMarkers(server.address, "plain reply", SENT, 5000)
    ).toEqual({ ok: true, text: "plain reply", retrievals: 0 })
    expect(server.seen).toEqual([])
  }, 30_000)

  it("leaves text without a marker as it is on a Unix socket", async () => {
    expect(
      await resolveMarkers(
        { kind: "unix", socketPath: "/nonexistent.sock" },
        "plain reply",
        SENT,
        5000
      )
    ).toEqual({ ok: true, text: "plain reply", retrievals: 0 })
  })

  it("replaces every occurrence of a marker with the original, fetched once", async () => {
    const server = await fake(retrieval({ [HASH]: ORIGINAL }))
    const result = await resolveMarkers(
      server.address,
      `a <<ccr:${HASH},text,22>> b <<ccr:${HASH},text,22>> c`,
      SENT,
      5000
    )
    expect(result).toEqual({
      ok: true,
      text: `a ${ORIGINAL} b ${ORIGINAL} c`,
      retrievals: 1,
    })
    expect(server.seen.map((seen) => `${seen.method} ${seen.path}`)).toEqual([
      `GET /v1/retrieve/${HASH}`,
    ])
  }, 30_000)

  it("resolves two different markers", async () => {
    const second = "lorem-second-piece-2"
    const server = await fake(retrieval({ [HASH]: ORIGINAL, [OTHER]: second }))
    const result = await resolveMarkers(
      server.address,
      `<<ccr:${HASH}>> and <<ccr:${OTHER},json,9>>`,
      [`${ORIGINAL} then ${second}`],
      5000
    )
    expect(result).toEqual({
      ok: true,
      text: `${ORIGINAL} and ${second}`,
      retrievals: 2,
    })
  }, 30_000)

  it("refuses a hash whose content the gate did not send", async () => {
    const server = await fake(
      retrieval({ [HASH]: "lorem-someone-elses-content-3" })
    )
    expect(
      await resolveMarkers(
        server.address,
        `x <<ccr:${HASH},text,3>>`,
        SENT,
        5000
      )
    ).toEqual({ ok: false })
  }, 30_000)

  it("refuses the whole reply when one of two markers is not the gate's", async () => {
    const server = await fake(
      retrieval({ [HASH]: ORIGINAL, [OTHER]: "lorem-foreign-4" })
    )
    expect(
      await resolveMarkers(
        server.address,
        `<<ccr:${HASH}>> <<ccr:${OTHER}>>`,
        SENT,
        5000
      )
    ).toEqual({ ok: false })
  }, 30_000)

  it.each([
    ["a hash Headroom no longer holds", { status: 404, body: "{}" }],
    ["an error status", { status: 500, body: "{}" }],
    ["a body that is not JSON", { status: 200, body: "<html>" }],
    ["an empty original", { status: 200, body: '{"original_content":""}' }],
    ["a non-string original", { status: 200, body: '{"original_content":7}' }],
  ])(
    "is unresolved for %s",
    async (_name, answer) => {
      const server = await fake(() => answer)
      expect(
        await resolveMarkers(server.address, `<<ccr:${HASH}>>`, SENT, 5000)
      ).toEqual({ ok: false })
    },
    30_000
  )

  it("is unresolved when Headroom cannot be reached", async () => {
    expect(
      await resolveMarkers(await closedPort(), `<<ccr:${HASH}>>`, SENT, 5000)
    ).toEqual({ ok: false })
  }, 30_000)

  it("is unresolved on a Unix socket, which Headroom does not serve retrieval on", async () => {
    expect(
      await resolveMarkers(
        { kind: "unix", socketPath: "/nonexistent.sock" },
        `<<ccr:${HASH}>>`,
        SENT,
        5000
      )
    ).toEqual({ ok: false })
  })

  it("is unresolved for the bracket form that tells the model to retrieve", async () => {
    const server = await fake(retrieval({ [HASH]: ORIGINAL }))
    expect(
      await resolveMarkers(
        server.address,
        `[20 items compressed. Retrieve more: hash=${HASH}]`,
        SENT,
        5000
      )
    ).toEqual({ ok: false })
    expect(server.seen).toEqual([])
  }, 30_000)

  it("is unresolved for more distinct markers than the cap, and asks for none", async () => {
    const server = await fake(retrieval({}))
    const hashes = Array.from({ length: MAX_RETRIEVALS + 1 }, (_value, index) =>
      index.toString(16).padStart(24, "0")
    )
    expect(
      await resolveMarkers(
        server.address,
        hashes.map((hash) => `<<ccr:${hash}>>`).join(" "),
        SENT,
        5000
      )
    ).toEqual({ ok: false })
    expect(server.seen).toEqual([])
  }, 30_000)

  it("ignores text that only looks like a marker", async () => {
    const server = await fake(retrieval({}))
    const text = "<<ccr:xyz>> and <<ccr:0123>>"
    expect(await resolveMarkers(server.address, text, SENT, 5000)).toEqual({
      ok: true,
      text,
      retrievals: 0,
    })
    expect(server.seen).toEqual([])
  }, 30_000)
})
