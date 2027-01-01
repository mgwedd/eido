/**
 * The relay as a gateway, end to end in one process: two fake upstreams
 * ("things" and "eido", SDK Servers with no Things or eido behind them) dial
 * out with their own agent tokens, and an SDK client signs in and uses the
 * merged, prefixed tool list.
 */
/* eslint-disable @typescript-eslint/require-await -- stand-ins for async interfaces */

import { afterAll as after, beforeAll as before, describe, it } from "vitest"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server as HttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"

import { loadRelayConfig, type RelayConfig } from "../relay/config.js"
import { hashPassphrase, sha256, sha256Hex } from "../relay/crypto.js"
import { RelayOAuthProvider } from "../relay/oauth.js"
import { createRelay, type Relay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"
import { RelayClientTransport } from "../relay-transport.js"

const CHEAP = { N: 1024, r: 8, p: 1 }
const PASSPHRASE = "correct horse battery"
const EIDO_PASSPHRASE = "eido staple passkey"
const THINGS_TOKEN = "things-agent-token-for-tests"
const EIDO_TOKEN = "eido-agent-token-for-tests"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

function listen(server: HttpServer): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port)
    )
  )
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(
  check: () => boolean,
  what: string,
  ms = 3000
): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20))
    if (check()) return
  assert.fail(`timed out waiting for ${what}`)
}

/** A fake upstream whose tools a test can change while it runs. */
class FakeUpstream {
  tools: { name: string; description: string }[]
  server: Server
  transport: RelayClientTransport | undefined
  calls: string[] = []

  constructor(
    readonly name: string,
    tools: string[],
    public instructions?: string
  ) {
    this.tools = tools.map((t) => ({ name: t, description: `${name} ${t}` }))
    this.server = this.make()
  }

  private make(): Server {
    const server = new Server(
      { name: `fake-${this.name}`, version: "0.0.0" },
      {
        capabilities: { tools: { listChanged: true } },
        ...(this.instructions ? { instructions: this.instructions } : {}),
      }
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools.map((t) => ({
        ...t,
        inputSchema: { type: "object" as const },
      })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      this.calls.push(req.params.name)
      return {
        content: [{ type: "text", text: `${this.name}:${req.params.name}` }],
      }
    })
    return server
  }

  async connect(agentPort: number, token: string): Promise<void> {
    this.transport = new RelayClientTransport({
      baseUrl: new URL(`http://127.0.0.1:${agentPort}`),
      token,
      pollWaitSec: 1,
      log: () => undefined,
    })
    await this.server.connect(this.transport)
  }

  async disconnect(): Promise<void> {
    await this.server.close()
    this.server = this.make()
  }
}

describe("relay as a gateway", () => {
  let publicServer: HttpServer
  let agentServer: HttpServer
  let relay: Relay
  let base: URL
  let agentPort: number
  const things = new FakeUpstream(
    "things",
    ["add_todo", "list_today"],
    "Things keeps to-dos."
  )
  const eido = new FakeUpstream("eido", ["status"])

  before(async () => {
    publicServer = createServer()
    agentServer = createServer()
    const publicPort = await listen(publicServer)
    agentPort = await listen(agentServer)
    base = new URL(`http://127.0.0.1:${publicPort}`)
    const config: RelayConfig = {
      publicUrl: base,
      resourceUrl: new URL("/mcp", base),
      listen: { host: "127.0.0.1", port: publicPort },
      agentListen: { host: "127.0.0.1", port: agentPort },
      stateDir: "",
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase(PASSPHRASE, CHEAP),
      agentTokenHash: Buffer.alloc(0),
      upstreams: [
        {
          name: "things",
          label: "Things",
          purpose: "read and change your to-dos",
          agentTokenHash: sha256(THINGS_TOKEN),
        },
        {
          name: "eido",
          label: "eido",
          purpose: "see what eido shows it",
          startCommand: "cd ~/dev/eido && pnpm stack:update",
          agentTokenHash: sha256(EIDO_TOKEN),
          passphraseHash: await hashPassphrase(EIDO_PASSPHRASE, CHEAP),
        },
      ],
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      requestTimeoutMs: 3000,
      maxClients: 10,
      trustProxy: "loopback",
      allowedClients: undefined,
      serviceName: "Mac",
      consentPurpose: "use the tools it offers",
      scope: "mcp",
    }
    relay = createRelay(config, {
      store: new MemoryStateStore(),
      disableRateLimit: true,
      connectWaitMs: 100,
      gatewayTiming: { onlineGraceMs: 300, checkIntervalMs: 50 },
    })
    publicServer.on("request", relay.publicApp)
    agentServer.on("request", relay.agentApp)
    await things.connect(agentPort, THINGS_TOKEN)
    await eido.connect(agentPort, EIDO_TOKEN)
    const gw = relay.gateway
    assert.ok(gw)
    await until(
      () => gw.currentTools(["things", "eido"]).length === 3,
      "both upstreams' tools"
    )
  })

  after(async () => {
    await things.server.close()
    await eido.server.close()
    relay.close()
    publicServer.closeAllConnections()
    agentServer.closeAllConnections()
    publicServer.close()
    agentServer.close()
  })

  /** Register, consent with the given ticks and passphrases, and swap the code for tokens. */
  async function signIn(
    ticks: string[],
    extra: Record<string, string> = {}
  ): Promise<{
    status: number
    html?: string
    tokens?: { access_token: string; refresh_token: string }
    clientId: string
  }> {
    const reg = await fetch(new URL("/register", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      }),
    })
    assert.equal(reg.status, 201)
    const { client_id: clientId } = (await reg.json()) as { client_id: string }
    const verifier = "v".repeat(64)
    const authUrl = new URL("/authorize", base)
    authUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: new URL("/mcp", base).href,
    }).toString()
    const page = await (await fetch(authUrl)).text()
    assert.match(page, /name="scope" value="things" checked/)
    assert.match(page, /name="scope" value="eido" checked/)
    assert.match(page, /name="passphrase_eido"/)
    assert.doesNotMatch(page, /name="passphrase_things"/)
    const pending = /name="pending" value="([^"]+)"/.exec(page)?.[1]
    assert.ok(pending)
    const form = new URLSearchParams({
      pending,
      passphrase: PASSPHRASE,
      decision: "allow",
      ...extra,
    })
    for (const t of ticks) form.append("scope", t)
    const consent = await fetch(new URL("/consent", base), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base.origin,
      },
      body: form.toString(),
    })
    if (consent.status !== 302)
      return { status: consent.status, html: await consent.text(), clientId }
    const code =
      new URL(consent.headers.get("location") ?? "").searchParams.get("code") ??
      ""
    const tokenRes = await fetch(new URL("/token", base), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: CALLBACK,
        resource: new URL("/mcp", base).href,
      }).toString(),
    })
    assert.equal(tokenRes.status, 200)
    return {
      status: 302,
      tokens: (await tokenRes.json()) as {
        access_token: string
        refresh_token: string
      },
      clientId,
    }
  }

  async function connect(
    accessToken: string
  ): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    })
    const client = new Client({ name: "claude-test", version: "0.0.0" })
    await client.connect(transport)
    return { client, transport }
  }

  it("advertises one scope per upstream", async () => {
    const meta = (await (
      await fetch(new URL("/.well-known/oauth-authorization-server", base))
    ).json()) as {
      scopes_supported: string[]
    }
    assert.deepEqual(meta.scopes_supported, ["things", "eido"])
  })

  it("refuses an agent token it does not know, and accepts each upstream's own", async () => {
    const poll = (token: string) =>
      fetch(`http://127.0.0.1:${agentPort}/agent/poll?wait=0`, {
        headers: { authorization: `Bearer ${token}` },
      })
    assert.equal((await poll("wrong")).status, 401)
    assert.notEqual((await poll(THINGS_TOKEN)).status, 401)
    assert.notEqual((await poll(EIDO_TOKEN)).status, 401)
  })

  it("merges both upstreams' tools under prefixed names and routes calls back", async () => {
    const signed = await signIn(["things", "eido"], {
      passphrase_eido: EIDO_PASSPHRASE,
    })
    assert.ok(signed.tokens)
    const { client } = await connect(signed.tokens.access_token)
    assert.deepEqual(client.getServerCapabilities()?.tools, {
      listChanged: true,
    })
    assert.match(
      client.getInstructions() ?? "",
      /things__\*: Things keeps to-dos\./
    )
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "eido__status",
      "relay__status",
      "things__add_todo",
      "things__list_today",
    ])
    const status = await client.callTool({
      name: "relay__status",
      arguments: {},
    })
    assert.deepEqual(status.content, [
      {
        type: "text",
        text: "Things (things__*): connected, 2 tools.\neido (eido__*): connected, 1 tool.",
      },
    ])
    const called = await client.callTool({
      name: "things__add_todo",
      arguments: {},
    })
    assert.deepEqual(called.content, [
      { type: "text", text: "things:add_todo" },
    ])
    assert.deepEqual(things.calls.at(-1), "add_todo")
    const other = await client.callTool({ name: "eido__status", arguments: {} })
    assert.deepEqual(other.content, [{ type: "text", text: "eido:status" }])
    await assert.rejects(
      client.callTool({ name: "add_todo", arguments: {} }),
      /Unknown tool/
    )
    await client.close()
  })

  it("asks for an upstream's own passphrase before granting it", async () => {
    const without = await signIn(["things", "eido"])
    assert.equal(without.status, 401)
    assert.match(without.html ?? "", /The eido passphrase is not right/)
    const wrong = await signIn(["eido"], {
      passphrase_eido: "not the eido one",
    })
    assert.equal(wrong.status, 401)
    const none = await signIn([])
    assert.equal(none.status, 400)
  })

  it("shows and serves only the upstreams a grant covers", async () => {
    const signed = await signIn(["things"])
    assert.ok(signed.tokens)
    const { client } = await connect(signed.tokens.access_token)
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "relay__status",
      "things__add_todo",
      "things__list_today",
    ])
    const status = await client.callTool({
      name: "relay__status",
      arguments: {},
    })
    assert.doesNotMatch(JSON.stringify(status.content), /eido/)
    const before = eido.calls.length
    await assert.rejects(
      client.callTool({ name: "eido__status", arguments: {} }),
      /Unknown tool/
    )
    assert.equal(eido.calls.length, before, "eido never saw the call")
    await client.close()
  })

  it("answers a session only for the client that opened it", async () => {
    const a = await signIn(["things"])
    const b = await signIn(["things"])
    assert.ok(a.tokens && b.tokens)
    const { client, transport } = await connect(a.tokens.access_token)
    const sessionId = transport.sessionId
    assert.ok(sessionId)
    const hijack = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${b.tokens.access_token}`,
        "mcp-session-id": sessionId,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    })
    assert.equal(hijack.status, 404)
    await client.close()
  })

  it("finds tools that change, tells connected clients, and forgets an upstream that drops", async () => {
    const signed = await signIn(["things", "eido"], {
      passphrase_eido: EIDO_PASSPHRASE,
    })
    assert.ok(signed.tokens)
    const { client } = await connect(signed.tokens.access_token)
    let notified = 0
    client.setNotificationHandler(
      ToolListChangedNotificationSchema,
      async () => {
        notified++
      }
    )
    // Let the client's GET stream open before anything changes.
    await wait(200)

    // A tool appears on Things, which says so; the gateway re-lists and tells the client.
    things.tools.push({
      name: "complete_todo",
      description: "things complete_todo",
    })
    await things.server.sendToolListChanged()
    await until(() => notified >= 1, "a tools/list_changed notification")
    assert.ok(
      (await client.listTools()).tools.some(
        (t) => t.name === "things__complete_todo"
      )
    )

    // eido stops polling: its tools stay listed, and only calls to them fail,
    // as a failed tool rather than a protocol error.
    const seen = notified
    await eido.disconnect()
    await wait(500)
    assert.equal(notified, seen, "the list did not change")
    assert.ok(
      (await client.listTools()).tools.some((t) => t.name === "eido__status")
    )
    const failed = await client.callTool({
      name: "eido__status",
      arguments: {},
    })
    assert.equal(failed.isError, true)
    const [why] = failed.content as { type: string; text: string }[]
    assert.match(
      why?.text ?? "",
      /^eido is not connected: the relay last heard from it \d+ seconds? ago\. Nothing was done\./
    )
    assert.match(
      why?.text ?? "",
      /run this on the Mac: cd ~\/dev\/eido && pnpm stack:update$/
    )

    // eido comes back with a new tool, found without being told.
    eido.tools = [
      { name: "status", description: "eido status" },
      { name: "proposals", description: "eido proposals" },
    ]
    await eido.connect(agentPort, EIDO_TOKEN)
    await until(
      () => relay.gateway?.currentTools(["eido"]).length === 2,
      "eido's tools after it reconnects"
    )
    assert.ok(
      (await client.listTools()).tools.some((t) => t.name === "eido__proposals")
    )
    await client.close()
  })

  it("gives a session the instructions of an agent that changed them, without ending it or losing a call", async () => {
    const signed = await signIn(["things", "eido"], {
      passphrase_eido: EIDO_PASSPHRASE,
    })
    assert.ok(signed.tokens)
    const { client, transport } = await connect(signed.tokens.access_token)
    const session = transport.sessionId
    eido.instructions = "eido asks before it changes anything."
    await eido.disconnect()
    await wait(400)
    const ran = eido.calls.length
    // Under way while eido comes back, which is when an ended session would lose them.
    const calls = Promise.all(
      [1, 2, 3].map(() =>
        client.callTool({ name: "eido__status", arguments: {} })
      )
    )
    await eido.connect(agentPort, EIDO_TOKEN)
    const texts = (await calls).map((r) =>
      (r.content as { text: string }[]).map((c) => c.text)
    )
    assert.equal(eido.calls.length, ran + 3, "each ran once")
    assert.deepEqual(
      texts.map(([first]) => first),
      ["eido:status", "eido:status", "eido:status"]
    )
    const added = texts.flatMap(([, ...rest]) => rest)
    assert.equal(added.length, 1, "given once")
    assert.match(
      added[0] ?? "",
      /Tools named eido__\*: eido asks before it changes anything\.$/
    )
    assert.equal(transport.sessionId, session)
    await client.close()
  })

  it("re-lists live, so a change the upstream never announced still shows", async () => {
    const signed = await signIn(["things"])
    assert.ok(signed.tokens)
    const { client } = await connect(signed.tokens.access_token)
    things.tools.push({
      name: "silent_tool",
      description: "added without a notification",
    })
    assert.ok(
      (await client.listTools()).tools.some(
        (t) => t.name === "things__silent_tool"
      )
    )
    await client.close()
  })
})

describe("a grant from a plain relay, kept by a gateway", () => {
  const PUBLIC = new URL("https://mac.example.ts.net")
  const RESOURCE = new URL("/mcp", PUBLIC)

  async function provider(
    store: MemoryStateStore,
    opts: { scope?: string; upstreams?: string[] },
    now: () => number = Date.now
  ): Promise<RelayOAuthProvider> {
    return new RelayOAuthProvider({
      publicUrl: PUBLIC,
      resourceUrl: RESOURCE,
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase(PASSPHRASE, CHEAP),
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      maxClients: 5,
      store,
      now,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.upstreams
        ? {
            upstreams: opts.upstreams.map((name) => ({
              name,
              label: name,
              purpose: "use it",
            })),
          }
        : {}),
    })
  }

  /** A refresh token issued by `p`, through its own consent and code exchange. */
  async function grant(
    p: RelayOAuthProvider,
    client: OAuthClientInformationFull,
    ticks?: string[]
  ): Promise<string> {
    let html = ""
    const res = {
      setHeader: () => res,
      status: () => res,
      type: () => res,
      send: (body: string) => {
        html = body
        return res
      },
    }
    await p.authorize(
      client,
      { codeChallenge: "c", redirectUri: CALLBACK, resource: RESOURCE },
      res as never
    )
    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? ""
    const outcome = await p.completeConsent(
      pending,
      PASSPHRASE,
      true,
      ticks ? { scopes: ticks } : {}
    )
    assert.equal(outcome.kind, "redirect")
    const code =
      new URL(
        outcome.kind === "redirect" ? outcome.location : ""
      ).searchParams.get("code") ?? ""
    const tokens = await p.exchangeAuthorizationCode(client, code)
    assert.ok(tokens.refresh_token)
    return tokens.refresh_token
  }

  it("refreshes a Things relay's grant as a grant for the things upstream", async () => {
    const store = new MemoryStateStore()
    const plain = await provider(store, { scope: "things" })
    const registered = await plain.clientsStore.registerClient?.({
      client_id: "claude",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    assert.ok(registered)
    const refresh = await grant(plain, registered)

    const gateway = await provider(store, { upstreams: ["things", "eido"] })
    const client = await gateway.clientsStore.getClient("claude")
    assert.ok(client, "the registration carries over")
    assert.equal(
      client.scope,
      "things eido",
      "and may now ask for either upstream"
    )
    const tokens = await gateway.exchangeRefreshToken(client, refresh)
    assert.equal(tokens.scope, "things")
    const info = await gateway.verifyAccessToken(tokens.access_token)
    assert.deepEqual(info.scopes, ["things"])
  })

  it("ends a grant whose every upstream was taken off the gateway", async () => {
    const store = new MemoryStateStore()
    const first = await provider(store, { upstreams: ["things", "eido"] })
    const registered = await first.clientsStore.registerClient?.({
      client_id: "claude",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    assert.ok(registered)
    const refresh = await grant(first, registered, ["eido"])
    const later = await provider(store, { upstreams: ["things"] })
    const client = await later.clientsStore.getClient("claude")
    assert.ok(client)
    await assert.rejects(
      later.exchangeRefreshToken(client, refresh),
      /sign in again/
    )
  })

  it("gives a refresh whose answer was lost only the upstreams still served", async () => {
    const store = new MemoryStateStore()
    const first = await provider(store, { upstreams: ["things", "eido"] })
    const client = await first.clientsStore.registerClient?.({
      client_id: "claude",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    assert.ok(client)
    const refresh = await grant(first, client, ["things", "eido"])
    await first.exchangeRefreshToken(client, refresh) // the answer is lost
    await provider(store, { upstreams: ["things"] })
    const back = await provider(
      store,
      { upstreams: ["things", "eido"] },
      () => Date.now() + 8 * 3_600_000
    )
    assert.equal(
      (await back.exchangeRefreshToken(client, refresh)).scope,
      "things"
    )
  })

  it("drops a removed upstream from idle grants at once, so adding it back needs consent", async () => {
    const store = new MemoryStateStore()
    const first = await provider(store, { upstreams: ["things", "eido"] })
    const registered = await first.clientsStore.registerClient?.({
      client_id: "claude",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    assert.ok(registered)
    const refresh = await grant(first, registered, ["things", "eido"])
    // eido is taken off and, before this grant is used again, put back.
    await provider(store, { upstreams: ["things"] })
    const again = await provider(store, { upstreams: ["things", "eido"] })
    const client = await again.clientsStore.getClient("claude")
    assert.ok(client)
    const tokens = await again.exchangeRefreshToken(client, refresh)
    assert.equal(tokens.scope, "things")
  })
})

describe("gateway settings", () => {
  const roots: string[] = []
  after(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true })
  })

  async function dir(
    files: Record<string, string>
  ): Promise<{ root: string; creds: string }> {
    const root = mkdtempSync(join(tmpdir(), "mcp-relay-gw-"))
    roots.push(root)
    const creds = join(root, "credentials")
    mkdirSync(creds, { mode: 0o700 })
    mkdirSync(join(root, "state"), { mode: 0o700 })
    writeFileSync(
      join(creds, "owner-passphrase-hash"),
      `${await hashPassphrase(PASSPHRASE, CHEAP)}\n`,
      { mode: 0o400 }
    )
    for (const [name, value] of Object.entries(files))
      writeFileSync(join(creds, name), `${value}\n`, { mode: 0o400 })
    return { root, creds }
  }

  function env(
    root: string,
    creds: string,
    extra: Record<string, string>
  ): NodeJS.ProcessEnv {
    return {
      MCP_RELAY_PUBLIC_URL: "https://mac.example.ts.net",
      MCP_RELAY_AGENT_LISTEN: "127.0.0.1:8788",
      MCP_RELAY_STATE_DIR: join(root, "state"),
      MCP_RELAY_CREDENTIALS_DIR: creds,
      ...extra,
    }
  }

  it("reads each upstream's token, label, purpose and optional passphrase", async () => {
    const { root, creds } = await dir({
      "agent-token-hash.things": sha256Hex(THINGS_TOKEN),
      "agent-token-hash.eido": sha256Hex(EIDO_TOKEN),
      "owner-passphrase-hash.eido": await hashPassphrase(
        EIDO_PASSPHRASE,
        CHEAP
      ),
    })
    const config = loadRelayConfig(
      env(root, creds, {
        MCP_RELAY_UPSTREAMS: "things, eido",
        MCP_RELAY_UPSTREAM_THINGS_LABEL: "Things",
        MCP_RELAY_UPSTREAM_THINGS_PURPOSE: "read and change your Things to-dos",
        // The older prefix reads the same.
        THINGS_RELAY_UPSTREAM_EIDO_START_COMMAND:
          "cd ~/dev/eido && pnpm stack:update",
        THINGS_RELAY_ON_MAC: "1",
      })
    )
    assert.deepEqual(
      config.upstreams?.map((u) => u.startCommand),
      [undefined, "cd ~/dev/eido && pnpm stack:update"]
    )
    assert.equal(config.onMac, true)
    assert.deepEqual(
      config.upstreams?.map((u) => [
        u.name,
        u.label,
        u.purpose,
        u.passphraseHash !== undefined,
      ]),
      [
        ["things", "Things", "read and change your Things to-dos", false],
        ["eido", "eido", "use the tools it offers", true],
      ]
    )
    assert.ok(
      config.upstreams?.[0]?.agentTokenHash.equals(sha256(THINGS_TOKEN))
    )
  })

  it("refuses two upstreams with one agent token, a missing token, a bad name, and MCP_RELAY_SCOPE", async () => {
    const same = await dir({
      "agent-token-hash.things": sha256Hex(THINGS_TOKEN),
      "agent-token-hash.eido": sha256Hex(THINGS_TOKEN),
    })
    assert.throws(
      () =>
        loadRelayConfig(
          env(same.root, same.creds, { MCP_RELAY_UPSTREAMS: "things,eido" })
        ),
      /same agent token/
    )
    const missing = await dir({
      "agent-token-hash.things": sha256Hex(THINGS_TOKEN),
    })
    assert.throws(
      () =>
        loadRelayConfig(
          env(missing.root, missing.creds, {
            MCP_RELAY_UPSTREAMS: "things,eido",
          })
        ),
      /agent-token-hash\.eido/
    )
    for (const bad of ["Things", "a__b", "a_b", "-x", "things,things"]) {
      assert.throws(
        () =>
          loadRelayConfig(
            env(missing.root, missing.creds, { MCP_RELAY_UPSTREAMS: bad })
          ),
        /MCP_RELAY_UPSTREAMS/,
        bad
      )
    }
    assert.throws(
      () =>
        loadRelayConfig(
          env(missing.root, missing.creds, { MCP_RELAY_UPSTREAMS: "relay" })
        ),
      /prefix of the relay's own tools/
    )
    for (const bad of [
      "echo $HOME",
      'say "hi"',
      "a # b",
      "a\nb",
      "x".repeat(201),
    ]) {
      assert.throws(
        () =>
          loadRelayConfig(
            env(missing.root, missing.creds, {
              MCP_RELAY_UPSTREAMS: "things",
              MCP_RELAY_UPSTREAM_THINGS_START_COMMAND: bad,
            })
          ),
        /MCP_RELAY_UPSTREAM_THINGS_START_COMMAND m/,
        bad
      )
    }
    assert.throws(
      () =>
        loadRelayConfig(
          env(missing.root, missing.creds, {
            MCP_RELAY_UPSTREAMS: "things",
            MCP_RELAY_SCOPE: "things",
          })
        ),
      /MCP_RELAY_SCOPE does not apply to a gateway/
    )
  })
})
