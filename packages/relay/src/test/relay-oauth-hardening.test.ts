/**
 * The relay's OAuth, hardened for running more than one relay on a Mac:
 *   - /mcp refuses a token issued for any other resource (RFC 8707 audience),
 *   - each relay grants its own configured scope,
 *   - a confidential client's secret is stored only as a digest and checked
 *     in constant time,
 *   - a client whose redirect URI is no longer on the allowlist is cut off.
 */

import { afterAll as after, beforeAll as before, describe, it } from "vitest"
import assert from "node:assert/strict"
import { createServer, type Server as HttpServer } from "node:http"
import type { AddressInfo } from "node:net"

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"

import { parseScope, type RelayConfig } from "../relay/config.js"
import { hashPassphrase, sha256, sha256Hex } from "../relay/crypto.js"
import {
  CLIENT_SECRET_DIGEST_PREFIX,
  RelayOAuthProvider,
} from "../relay/oauth.js"
import { createRelay, type Relay } from "../relay/server.js"
import { MemoryStateStore, emptyState } from "../relay/store.js"

const CHEAP = { N: 1024, r: 8, p: 1 }
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const FAR = Math.floor(Date.now() / 1000) + 86400

function provider(
  store: MemoryStateStore,
  scope?: string
): Promise<RelayOAuthProvider> {
  return hashPassphrase("correct horse battery", CHEAP).then(
    (ownerPassphraseHash) =>
      new RelayOAuthProvider({
        publicUrl: new URL("https://relay.example.com"),
        resourceUrl: new URL("https://relay.example.com/mcp"),
        redirectUris: [CALLBACK],
        ownerPassphraseHash,
        accessTokenTtlSec: 3600,
        refreshTokenTtlSec: 86400,
        maxClients: 5,
        store,
        ...(scope === undefined ? {} : { scope }),
      })
  )
}

function confidential(id: string, secret: string): OAuthClientInformationFull {
  return {
    client_id: id,
    client_id_issued_at: 1,
    client_secret: secret,
    redirect_uris: [CALLBACK],
    token_endpoint_auth_method: "client_secret_post",
  }
}

describe("relay scope", () => {
  it("defaults to things and accepts a plain name", () => {
    assert.equal(parseScope(undefined), "mcp")
    assert.equal(parseScope("  "), "mcp")
    assert.equal(parseScope("eido"), "eido")
  })

  it("refuses a value that is not one plain scope token", () => {
    for (const bad of ["things eido", "Eido", "-x", "x".repeat(41), 'a"b']) {
      assert.throws(() => parseScope(bad), /MCP_RELAY_SCOPE must be/, bad)
    }
  })

  it("grants only the configured scope", async () => {
    const p = await provider(new MemoryStateStore(), "eido")
    const register = p.clientsStore.registerClient?.bind(p.clientsStore)
    assert.ok(register)
    const client = await register({
      client_id: "c-scope",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    assert.equal(client.scope, "eido")
    const res = {
      setHeader: () => res,
      status: () => res,
      type: () => res,
      send: () => res,
    }
    await assert.rejects(
      p.authorize(
        client,
        { codeChallenge: "c", redirectUri: CALLBACK, scopes: ["things"] },
        res as never
      ),
      /only the "eido" scope is available/
    )
  })
})

describe("client secrets at rest", () => {
  it("stores a registered secret as a digest and returns it to the client once", async () => {
    const store = new MemoryStateStore()
    const p = await provider(store)
    const register = p.clientsStore.registerClient?.bind(p.clientsStore)
    assert.ok(register)
    const returned = await register(confidential("c-secret", "s3cret-value"))
    assert.equal(returned.client_secret, "s3cret-value")

    const saved = store.load().clients["c-secret"]
    assert.equal(
      saved?.client_secret,
      `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex("s3cret-value")}`
    )
    assert.doesNotMatch(JSON.stringify(store.load()), /s3cret-value/)
  })

  it("accepts the secret, refuses the digest or a wrong value, and leaves other cases to the SDK", async () => {
    const store = new MemoryStateStore()
    const p = await provider(store)
    const register = p.clientsStore.registerClient?.bind(p.clientsStore)
    assert.ok(register)
    await register(confidential("c-check", "s3cret-value"))
    const stored = `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex("s3cret-value")}`

    assert.deepEqual(p.checkClientSecret("c-check", "s3cret-value"), {
      kind: "ok",
      storedSecret: stored,
    })
    assert.deepEqual(p.checkClientSecret("c-check", stored), {
      kind: "invalid",
    })
    assert.deepEqual(p.checkClientSecret("c-check", "wrong"), {
      kind: "invalid",
    })
    assert.deepEqual(p.checkClientSecret("c-check", undefined), {
      kind: "skip",
    })
    assert.deepEqual(p.checkClientSecret("nobody", "s3cret-value"), {
      kind: "skip",
    })
    assert.deepEqual(p.checkClientSecret(undefined, "s3cret-value"), {
      kind: "skip",
    })
  })

  it("digests secrets left in cleartext by an older relay", async () => {
    const store = new MemoryStateStore()
    const old = emptyState()
    old.clients["c-old"] = confidential("c-old", "legacy-secret")
    store.save(old)

    const p = await provider(store)
    assert.equal(
      store.load().clients["c-old"]?.client_secret,
      `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex("legacy-secret")}`
    )
    assert.equal(p.checkClientSecret("c-old", "legacy-secret").kind, "ok")
  })
})

describe("redirect allowlist", () => {
  it("drops a registered client once its redirect URI leaves the allowlist", async () => {
    const store = new MemoryStateStore()
    const state = emptyState()
    state.clients["c-listed"] = confidential("c-listed", "listed-secret")
    state.clients["c-unlisted"] = {
      ...confidential("c-unlisted", "unlisted-secret"),
      redirect_uris: ["https://agent.example.com/callback"],
    }
    store.save(state)

    const p = await provider(store)
    assert.ok(await p.clientsStore.getClient("c-listed"))
    assert.equal(await p.clientsStore.getClient("c-unlisted"), undefined)
    assert.equal(
      p.checkClientSecret("c-unlisted", "unlisted-secret").kind,
      "skip"
    )
  })
})

describe("relay token checks over HTTP", () => {
  let server: HttpServer
  let relay: Relay
  let base: URL
  const store = new MemoryStateStore()

  before(async () => {
    server = createServer()
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    )
    const port = (server.address() as AddressInfo).port
    base = new URL(`http://127.0.0.1:${port}`)

    // A refresh token bound to another relay's /mcp, and a confidential client
    // whose secret an older relay left in cleartext.
    const state = emptyState()
    state.clients["c-public"] = {
      client_id: "c-public",
      client_id_issued_at: 1,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }
    state.clients["c-conf"] = {
      ...confidential("c-conf", "conf-secret"),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }
    state.clients["c-unlisted"] = {
      client_id: "c-unlisted",
      client_id_issued_at: 1,
      redirect_uris: ["https://agent.example.com/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }
    state.refreshTokens[sha256Hex("trr_unlisted")] = {
      clientId: "c-unlisted",
      familyId: "f-unlisted",
      scopes: ["eido"],
      resource: new URL("/mcp", base).href,
      expiresAt: FAR,
    }
    state.refreshTokens[sha256Hex("trr_elsewhere")] = {
      clientId: "c-public",
      familyId: "f-elsewhere",
      scopes: ["eido"],
      resource: "https://other-relay.example.com:10000/mcp",
      expiresAt: FAR,
    }
    state.refreshTokens[sha256Hex("trr_conf")] = {
      clientId: "c-conf",
      familyId: "f-conf",
      scopes: ["eido"],
      resource: new URL("/mcp", base).href,
      expiresAt: FAR,
    }
    store.save(state)

    const config: RelayConfig = {
      publicUrl: base,
      resourceUrl: new URL("/mcp", base),
      listen: { host: "127.0.0.1", port },
      agentListen: { host: "127.0.0.1", port: 0 },
      stateDir: "",
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase("correct horse battery", CHEAP),
      agentTokenHash: sha256("agent"),
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      requestTimeoutMs: 200,
      maxClients: 5,
      trustProxy: "loopback",
      allowedClients: undefined,
      serviceName: "eido",
      consentPurpose: "read eido's status",
      scope: "eido",
    }
    relay = createRelay(config, { store, disableRateLimit: true })
    server.on("request", relay.publicApp)
  })

  after(() => {
    relay.close()
    server.closeAllConnections()
    server.close()
  })

  function token(body: Record<string, string>): Promise<Response> {
    return fetch(new URL("/token", base), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    })
  }

  function mcp(accessToken: string): Promise<Response> {
    return fetch(new URL("/mcp", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
  }

  it("refuses at /mcp a token issued for another resource", async () => {
    const res = await token({
      grant_type: "refresh_token",
      refresh_token: "trr_elsewhere",
      client_id: "c-public",
    })
    assert.equal(res.status, 200)
    const tokens = (await res.json()) as { access_token: string }
    const call = await mcp(tokens.access_token)
    assert.equal(call.status, 401)
    assert.match(call.headers.get("www-authenticate") ?? "", /invalid_token/)
  })

  it("refuses a wrong client secret and accepts the right one", async () => {
    const wrong = await token({
      grant_type: "refresh_token",
      refresh_token: "trr_conf",
      client_id: "c-conf",
      client_secret: "not-it",
    })
    assert.equal(wrong.status, 400)
    assert.equal(
      ((await wrong.json()) as { error: string }).error,
      "invalid_client"
    )

    const digest = await token({
      grant_type: "refresh_token",
      refresh_token: "trr_conf",
      client_id: "c-conf",
      client_secret: `${CLIENT_SECRET_DIGEST_PREFIX}${sha256Hex("conf-secret")}`,
    })
    assert.equal(digest.status, 400)

    const right = await token({
      grant_type: "refresh_token",
      refresh_token: "trr_conf",
      client_id: "c-conf",
      client_secret: "conf-secret",
    })
    assert.equal(right.status, 200)
    const tokens = (await right.json()) as {
      access_token: string
      scope: string
    }
    assert.equal(tokens.scope, "eido")
    // Issued for this relay's /mcp, so the audience check lets it through to
    // the (absent) Mac rather than refusing it.
    const call = await mcp(tokens.access_token)
    assert.equal(call.status, 200)
  })

  it("refuses a refresh from a client whose redirect URI is off the allowlist", async () => {
    const res = await token({
      grant_type: "refresh_token",
      refresh_token: "trr_unlisted",
      client_id: "c-unlisted",
    })
    assert.equal(res.status, 400)
    assert.equal(
      ((await res.json()) as { error: string }).error,
      "invalid_client"
    )
  })

  it("advertises the configured scope in its resource metadata", async () => {
    const res = await fetch(
      new URL("/.well-known/oauth-protected-resource/mcp", base)
    )
    const meta = (await res.json()) as { scopes_supported?: string[] }
    assert.deepEqual(meta.scopes_supported, ["eido"])
  })
})
