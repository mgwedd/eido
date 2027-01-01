/**
 * A gateway's client sessions and its HTTP edge over time: idle and refused
 * streams, shutdown with a call waiting, and what gets logged. The agent is a
 * hub driven by hand.
 */

import { afterEach, describe, it, vi } from "vitest"
import assert from "node:assert/strict"
import { createServer, type Server as HttpServer } from "node:http"
import type { AddressInfo } from "node:net"

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"

import type { RelayConfig } from "../relay/config.js"
import { hashPassphrase, sha256 } from "../relay/crypto.js"
import { createRelay, MAX_SESSIONS, type Relay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"

const PASSPHRASE = "correct horse battery"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const DAY = 86_400
const HOUR_MS = 3_600_000
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("gateway sessions", () => {
  const closers: (() => void)[] = []
  afterEach(() => {
    for (const close of closers.splice(0)) close()
    vi.restoreAllMocks()
  })

  async function start(now: () => number = Date.now) {
    const server: HttpServer = createServer()
    const port = await new Promise<number>((r) =>
      server.listen(0, "127.0.0.1", () =>
        r((server.address() as AddressInfo).port)
      )
    )
    const base = new URL(`http://127.0.0.1:${port}`)
    const resource = new URL("/mcp", base)
    const config: RelayConfig = {
      publicUrl: base,
      resourceUrl: resource,
      listen: { host: "127.0.0.1", port },
      agentListen: { host: "127.0.0.1", port: 0 },
      stateDir: "",
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase(PASSPHRASE, {
        N: 1024,
        r: 8,
        p: 1,
      }),
      agentTokenHash: Buffer.alloc(0),
      upstreams: [
        {
          name: "a",
          label: "A",
          purpose: "use it",
          agentTokenHash: sha256("agent"),
        },
      ],
      accessTokenTtlSec: 30 * DAY,
      refreshTokenTtlSec: 60 * DAY,
      requestTimeoutMs: 5000,
      maxClients: 5,
      trustProxy: "loopback",
      allowedClients: undefined,
      serviceName: "Mac",
      consentPurpose: "use it",
      scope: "mcp",
    }
    const relay: Relay = createRelay(config, {
      store: new MemoryStateStore(),
      disableRateLimit: true,
      now,
      gatewayTiming: {
        sweepIntervalMs: 10,
        onlineGraceMs: 100 * HOUR_MS,
        listWaitMs: 0,
      },
    })
    server.on("request", relay.publicApp)
    closers.push(() => {
      relay.close()
      server.closeAllConnections()
      server.close()
    })
    const token = await grant(relay, resource)

    const post = (body: unknown, session?: string) =>
      fetch(resource, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(body),
      })
    const open = async (): Promise<string> => {
      const res = await post({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      })
      await res.text()
      const id = res.headers.get("mcp-session-id")
      assert.ok(id)
      return id
    }
    const ping = async (session: string) => {
      const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, session)
      await res.text()
      return res.status
    }
    const stream = (session: string, signal: AbortSignal) =>
      fetch(resource, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "text/event-stream",
          "mcp-session-id": session,
        },
        signal,
      })
    return { relay, resource, post, open, ping, stream }
  }

  async function grant(relay: Relay, resource: URL): Promise<string> {
    const client = (await relay.provider.clientsStore.registerClient?.({
      client_id: "claude",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)) as OAuthClientInformationFull
    let html = ""
    const res = {
      setHeader: () => res,
      status: () => res,
      type: () => res,
      send: (b: string) => ((html = b), res),
    }
    await relay.provider.authorize(
      client,
      { codeChallenge: "c", redirectUri: CALLBACK, resource },
      res as never
    )
    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? ""
    const outcome = await relay.provider.completeConsent(
      pending,
      PASSPHRASE,
      true,
      { scopes: ["a"] }
    )
    assert.equal(outcome.kind, "redirect")
    const code =
      new URL(
        outcome.kind === "redirect" ? outcome.location : ""
      ).searchParams.get("code") ?? ""
    return (await relay.provider.exchangeAuthorizationCode(client, code))
      .access_token
  }

  it("keeps an idle session for a day, not an hour", async () => {
    let offset = 0
    const r = await start(() => Date.now() + offset)
    const session = await r.open()
    offset = 2 * HOUR_MS
    await wait(50)
    assert.equal(await r.ping(session), 200)
    offset += 25 * HOUR_MS
    await wait(50)
    assert.equal(await r.ping(session), 404)
  })

  it("still counts a session as streaming after refusing it a second stream", async () => {
    const r = await start()
    const session = await r.open()
    const abort = new AbortController()
    closers.unshift(() => abort.abort())
    const first = await r.stream(session, abort.signal)
    assert.equal(first.status, 200)
    // Read it, or fetch may collect the response and close the stream.
    void first.text().catch(() => undefined)
    const second = await r.stream(session, abort.signal)
    assert.equal(second.status, 409)
    await second.text()
    await wait(20)
    // Filling the table drops idle sessions first, oldest first.
    for (let i = 0; i < MAX_SESSIONS; i++) await r.open()
    assert.equal(await r.ping(session), 200)
  })

  it(
    "answers a waiting call before it closes the session on shutdown",
    { timeout: 4000 },
    async () => {
      const r = await start()
      const session = await r.open()
      const hub = r.relay.gateway?.hub("a")
      assert.ok(hub)
      const poll = hub.poll(2000)
      const call = r.post(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "a__x" },
        },
        session
      )
      await poll
      // The gateway's own initialize may have been first out.
      await wait(100)
      r.relay.close()
      const body = (await (await call).json()) as {
        result: { isError: boolean; content: { text: string }[] }
      }
      assert.equal(body.result.isError, true)
      assert.match(body.result.content[0]?.text ?? "", /shutting down/)
    }
  )

  it("timestamps its log lines and notes a 401 and an unknown session, without their values", async () => {
    let logged = ""
    const r = await start()
    vi.spyOn(process.stderr, "write").mockImplementation(
      (chunk: string | Uint8Array) => ((logged += String(chunk)), true)
    )
    await (
      await fetch(r.resource, {
        method: "POST",
        headers: { authorization: "Bearer not-a-real-token" },
      })
    ).text()
    await r.ping("not-a-real-session")
    await wait(20)
    vi.restoreAllMocks()
    assert.match(
      logged,
      /^\d{4}-\d\d-\d\dT[\d:.]+Z mcp-relay: mcp: 401 for POST \(token not accepted\)$/m
    )
    assert.match(logged, /mcp-relay: mcp: 404 for POST, unknown session$/m)
    assert.doesNotMatch(logged, /not-a-real/)
  })
})
