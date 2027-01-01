/**
 * End to end, in one process: Claude's side (the SDK client) talks OAuth and
 * MCP to the relay's public app; the "Mac" (an SDK Server with one fake tool,
 * no Things) dials out to the relay's agent app. Nothing here touches Things,
 * AppleScript or the Keychain.
 */
/* eslint-disable @typescript-eslint/require-await -- stand-ins for async interfaces */

import { afterAll as after, beforeAll as before, describe, it } from "vitest"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  createServer,
  request as httpRequest,
  type Server as HttpServer,
} from "node:http"
import type { AddressInfo } from "node:net"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

import type { RelayConfig } from "../relay/config.js"
import { hashPassphrase, sha256 } from "../relay/crypto.js"
import { createRelay, type Relay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"
import { RelayClientTransport } from "../relay-transport.js"

const PASSPHRASE = "correct horse battery"
const AGENT_TOKEN = "agent-token-for-tests-only"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

function listen(server: HttpServer): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port)
    )
  )
}

describe("relay end to end", () => {
  let publicServer: HttpServer
  let agentServer: HttpServer
  let relay: Relay
  let base: URL
  let mac: Server
  let macTransport: RelayClientTransport

  before(async () => {
    publicServer = createServer()
    agentServer = createServer()
    const publicPort = await listen(publicServer)
    const agentPort = await listen(agentServer)
    base = new URL(`http://127.0.0.1:${publicPort}`)

    const config: RelayConfig = {
      publicUrl: base,
      resourceUrl: new URL("/mcp", base),
      listen: { host: "127.0.0.1", port: publicPort },
      agentListen: { host: "127.0.0.1", port: agentPort },
      stateDir: "",
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase(PASSPHRASE, {
        N: 1024,
        r: 8,
        p: 1,
      }),
      agentTokenHash: sha256(AGENT_TOKEN),
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      requestTimeoutMs: 5000,
      maxClients: 5,
      trustProxy: "loopback",
      allowedClients: undefined,
      serviceName: "Things",
      consentPurpose: "read and change your Things to-dos",
      scope: "things",
    }
    relay = createRelay(config, {
      store: new MemoryStateStore(),
      disableRateLimit: true,
    })
    publicServer.on("request", relay.publicApp)
    agentServer.on("request", relay.agentApp)

    mac = new Server(
      { name: "fake-things", version: "0.0.0" },
      { capabilities: { tools: {} } }
    )
    mac.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "echo",
          description: "echo",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
          },
        },
      ],
    }))
    mac.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [
        {
          type: "text",
          text: `echo:${(req.params.arguments?.text as string | undefined) ?? ""}`,
        },
      ],
    }))
    macTransport = new RelayClientTransport({
      baseUrl: new URL(`http://127.0.0.1:${agentPort}`),
      token: AGENT_TOKEN,
      pollWaitSec: 1,
      log: () => undefined,
    })
    await mac.connect(macTransport)
    // Let the first poll land so the relay sees the Mac as connected.
    for (let i = 0; i < 50 && !relay.hub?.isOnline(); i++)
      await new Promise((r) => setTimeout(r, 20))
  })

  after(async () => {
    await mac.close()
    relay.close()
    publicServer.closeAllConnections()
    agentServer.closeAllConnections()
    publicServer.close()
    agentServer.close()
  })

  it("refuses /mcp without a token and points at the resource metadata", async () => {
    const res = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(res.status, 401)
    assert.match(
      res.headers.get("www-authenticate") ?? "",
      /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/
    )
  })

  it("refuses the agent listener without the agent token", async () => {
    const port = (agentServer.address() as AddressInfo).port
    const res = await fetch(`http://127.0.0.1:${port}/agent/poll?wait=0`, {
      headers: { authorization: "Bearer wrong" },
    })
    assert.equal(res.status, 401)
  })

  it("refuses a Host header that is not the public hostname", async () => {
    // fetch() rewrites Host, so send a raw request to test DNS-rebinding protection.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: Number(base.port),
          path: "/.well-known/oauth-authorization-server",
          headers: { host: "attacker.example" },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on("error", reject)
      req.end()
    })
    assert.equal(status, 403)
  })

  it("signs in with OAuth and PKCE, then lists and calls tools on the Mac", async () => {
    const meta = (await (
      await fetch(new URL("/.well-known/oauth-authorization-server", base))
    ).json()) as Record<string, string>
    assert.ok(
      meta.registration_endpoint &&
        meta.authorization_endpoint &&
        meta.token_endpoint
    )

    const reg = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      }),
    })
    assert.equal(reg.status, 201)
    const client = (await reg.json()) as { client_id: string }

    const verifier = "x".repeat(64)
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const authUrl = new URL(meta.authorization_endpoint)
    authUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "abc",
      scope: "things",
      resource: new URL("/mcp", base).href,
    }).toString()
    const page = await fetch(authUrl)
    assert.equal(page.status, 200)
    const html = await page.text()
    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1]
    assert.ok(pending)

    const consent = await fetch(new URL("/consent", base), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base.origin,
      },
      body: new URLSearchParams({
        pending,
        passphrase: PASSPHRASE,
        decision: "allow",
      }).toString(),
    })
    assert.equal(consent.status, 302)
    const location = new URL(consent.headers.get("location") ?? "")
    assert.equal(location.origin + location.pathname, CALLBACK)
    assert.equal(location.searchParams.get("state"), "abc")
    const code = location.searchParams.get("code")
    assert.ok(code)

    const tokenRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: CALLBACK,
        resource: new URL("/mcp", base).href,
      }).toString(),
    })
    assert.equal(tokenRes.status, 200)
    const tokens = (await tokenRes.json()) as {
      access_token: string
      refresh_token: string
    }

    // A client on the 2026-07-28 protocol first sends a stateless request. The
    // relay must answer 400 with an error that is not one of the modern
    // protocol's own codes, so the client falls back to initialize instead of
    // treating the relay as a modern server.
    const probe = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      }),
    })
    assert.equal(probe.status, 400)
    const probeBody = (await probe.json()) as { error?: { code?: number } }
    assert.ok(probeBody.error, "the 400 carries a JSON-RPC error")
    assert.ok(
      ![-32020, -32021, -32022, -32601].includes(probeBody.error.code ?? 0),
      "not a modern-protocol error code"
    )

    const claude = new Client({ name: "claude-test", version: "0.0.0" })
    await claude.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", base), {
        requestInit: {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        },
      })
    )
    const listed = await claude.listTools()
    assert.deepEqual(
      listed.tools.map((t) => t.name),
      ["echo"]
    )
    const called = await claude.callTool({
      name: "echo",
      arguments: { text: "hi" },
    })
    assert.deepEqual(called.content, [{ type: "text", text: "echo:hi" }])
    await claude.close()
  })

  it("works with the SDK's own OAuth client: discovery, registration, consent, refresh", async () => {
    // A stand-in for Claude's connector: the SDK client discovers the relay
    // from the 401, registers, sends the owner to consent, and finishes auth.
    let saved: {
      client?: OAuthClientInformationMixed
      tokens?: OAuthTokens
      verifier?: string
    } = {}
    let code: string | undefined
    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return CALLBACK
      },
      get clientMetadata(): OAuthClientMetadata {
        return {
          client_name: "SDK client",
          redirect_uris: [CALLBACK],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "client_secret_post",
        }
      },
      clientInformation: () => saved.client,
      saveClientInformation: (info) => {
        saved.client = info
      },
      tokens: () => saved.tokens,
      saveTokens: (t) => {
        saved.tokens = t
      },
      saveCodeVerifier: (v) => {
        saved.verifier = v
      },
      codeVerifier: () => saved.verifier ?? "",
      redirectToAuthorization: async (url) => {
        // The "owner" opens the page and allows with the passphrase.
        const page = await (await fetch(url)).text()
        const pending = /name="pending" value="([^"]+)"/.exec(page)?.[1]
        assert.ok(pending, "consent page shows a pending request")
        const res = await fetch(new URL("/consent", base), {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: base.origin,
          },
          body: new URLSearchParams({
            pending,
            passphrase: PASSPHRASE,
            decision: "allow",
          }).toString(),
        })
        const loc = new URL(res.headers.get("location") ?? "")
        assert.equal(loc.searchParams.get("iss"), base.href)
        code = loc.searchParams.get("code") ?? undefined
      },
    }

    const mcpUrl = new URL("/mcp", base)
    const first = new StreamableHTTPClientTransport(mcpUrl, {
      authProvider: provider,
    })
    const claude = new Client({ name: "sdk-oauth", version: "0.0.0" })
    await assert.rejects(claude.connect(first), UnauthorizedError)
    assert.ok(code, "consent produced a code")
    await first.finishAuth(code)
    assert.ok(saved.tokens?.access_token && saved.tokens.refresh_token)

    const second = new StreamableHTTPClientTransport(mcpUrl, {
      authProvider: provider,
    })
    const connected = new Client({ name: "sdk-oauth", version: "0.0.0" })
    await connected.connect(second)
    assert.deepEqual(
      (await connected.listTools()).tools.map((t) => t.name),
      ["echo"]
    )
    await connected.close()

    // Refresh through the token endpoint rotates the refresh token.
    const client = saved.client as { client_id: string; client_secret?: string }
    const refreshed = await fetch(new URL("/token", base), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: saved.tokens?.refresh_token ?? "",
        client_id: client.client_id,
        client_secret: client.client_secret ?? "",
      }).toString(),
    })
    assert.equal(refreshed.status, 200)
    const rotated = (await refreshed.json()) as OAuthTokens
    assert.notEqual(rotated.refresh_token, saved.tokens?.refresh_token)

    // Once the new one has been used, replaying the old one is refused and kills the grant.
    const again = await fetch(new URL("/token", base), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token ?? "",
        client_id: client.client_id,
        client_secret: client.client_secret ?? "",
      }).toString(),
    })
    assert.equal(again.status, 200)
    const replay = await fetch(new URL("/token", base), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: saved.tokens?.refresh_token ?? "",
        client_id: client.client_id,
        client_secret: client.client_secret ?? "",
      }).toString(),
    })
    assert.equal(replay.status, 400)
    const after = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(after.status, 401)
    saved = {}
  })

  it("refuses a cross-site consent POST", async () => {
    const res = await fetch(new URL("/consent", base), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://attacker.example",
      },
      body: new URLSearchParams({
        pending: "x",
        passphrase: PASSPHRASE,
        decision: "allow",
      }).toString(),
    })
    assert.equal(res.status, 403)
  })
})
