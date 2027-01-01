/**
 * What the relay refuses: a passphrase hash or a setting it cannot trust, and
 * a registration that asks for more than it gives.
 */

import { describe, it } from "vitest"
import assert from "node:assert/strict"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"
import type { Response } from "express"

import {
  loadRelayConfig,
  parseListen,
  parseRedirectUris,
  type InterfaceTable,
} from "../relay/config.js"
import { hashPassphrase, parsePassphraseHash } from "../relay/crypto.js"
import { RelayOAuthProvider, type ConsentOutcome } from "../relay/oauth.js"
import { createRelay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const salt = Buffer.alloc(16).toString("base64url")
const key = Buffer.alloc(32).toString("base64url")

describe("a passphrase hash", () => {
  it("is refused unless every part of it is sound", () => {
    assert.equal(
      parsePassphraseHash(`scrypt$1024$8$1$${salt}$${key}`).params.N,
      1024
    )
    for (const [bad, why] of [
      [`bcrypt$1024$8$1$${salt}$${key}`, /not in the form/],
      [`scrypt$1024$8$1$${salt}`, /not in the form/],
      [`scrypt$1000$8$1$${salt}$${key}`, /scrypt parameters/],
      [`scrypt$1024$0$1$${salt}$${key}`, /scrypt parameters/],
      [`scrypt$1024$8$x$${salt}$${key}`, /scrypt parameters/],
      [
        `scrypt$1024$8$1$${Buffer.alloc(8).toString("base64url")}$${key}`,
        /salt or key/,
      ],
      [`scrypt$1024$8$1$${salt}$${salt}`, /salt or key/],
    ] as const) {
      assert.throws(() => parsePassphraseHash(bad), why, bad)
    }
  })
})

describe("listen and redirect settings", () => {
  it("reads an interface's address and says which exist when it is missing", () => {
    const table = {
      eth0: [{ family: "IPv4", address: "172.20.0.2" }],
      six: [{ family: "IPv6", address: "fd00::1" }],
    } as unknown as InterfaceTable
    assert.deepEqual(parseListen("@eth0:8788", "x", table), {
      host: "172.20.0.2",
      port: 8788,
    })
    assert.throws(
      () => parseListen("@eth1:8788", "x", table),
      /no network interface "eth1" \(have: eth0, six\)/
    )
    assert.throws(() => parseListen("@six:8788", "x", table), /no IPv4 address/)
    assert.throws(() => parseListen("127.0.0.1", "x"), /expected host:port/)
    assert.throws(() => parseListen("127.0.0.1:70000", "x"), /bad port/)
  })

  it("refuses an empty allowlist and a fragment, and allows loopback http", () => {
    assert.throws(() => parseRedirectUris(" , "), /empty/)
    assert.throws(() => parseRedirectUris("https://claude.ai/cb#x"), /fragment/)
    assert.deepEqual(parseRedirectUris("http://localhost:9/cb"), [
      "http://localhost:9/cb",
    ])
  })
})

describe("client registration", () => {
  const provider = new RelayOAuthProvider({
    publicUrl: new URL("https://relay.example.com"),
    resourceUrl: new URL("https://relay.example.com/mcp"),
    redirectUris: [CALLBACK],
    ownerPassphraseHash: `scrypt$1024$8$1$${salt}$${key}`,
    accessTokenTtlSec: 3600,
    refreshTokenTtlSec: 86400,
    maxClients: 5,
    store: new MemoryStateStore(),
  })
  const register = (more: Record<string, unknown>) =>
    provider.clientsStore.registerClient?.({
      client_id: "c-asks",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      ...more,
    } as unknown as OAuthClientInformationFull)

  it("refuses an auth method, grant or response type it does not serve", () => {
    for (const [asked, why] of [
      [{ redirect_uris: [] }, /allowlist/],
      [{ redirect_uris: [CALLBACK, "https://evil.example/cb"] }, /allowlist/],
      [
        { token_endpoint_auth_method: "private_key_jwt" },
        /private_key_jwt is not supported/,
      ],
      [
        { grant_types: ["authorization_code", "client_credentials"] },
        /only authorization_code and refresh_token/,
      ],
      [{ response_types: ["token"] }, /only the code response type/],
      [{ client_id: undefined }, /client id/],
    ] as const) {
      assert.throws(() => register(asked), why, JSON.stringify(asked))
    }
  })
})

describe("an authorization code", () => {
  async function signIn() {
    const p = new RelayOAuthProvider({
      publicUrl: new URL("https://relay.example.com"),
      resourceUrl: new URL("https://relay.example.com/mcp"),
      redirectUris: [CALLBACK],
      ownerPassphraseHash: await hashPassphrase("correct horse battery", {
        N: 1024,
        r: 8,
        p: 1,
      }),
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      maxClients: 5,
      store: new MemoryStateStore(),
    })
    const register = async (id: string) =>
      (await p.clientsStore.registerClient?.({
        client_id: id,
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      } as unknown as OAuthClientInformationFull)) as OAuthClientInformationFull
    const client = await register("c-one")
    let html = ""
    const res = {
      setHeader: () => res,
      status: () => res,
      type: () => res,
      send: (s: string) => ((html = s), res),
    }
    await p.authorize(
      client,
      { codeChallenge: "c", redirectUri: CALLBACK, state: "s1" },
      res as unknown as Response
    )
    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? ""
    return { p, client, other: await register("c-two"), pending }
  }

  const codeFrom = (outcome: ConsentOutcome) => {
    assert.equal(outcome.kind, "redirect")
    return (
      new URL(
        outcome.kind === "redirect" ? outcome.location : ""
      ).searchParams.get("code") ?? ""
    )
  }

  it("is not given for a sign-in that is denied or unknown", async () => {
    const { p, pending } = await signIn()
    const denied = await p.completeConsent(pending, "", false)
    assert.equal(denied.kind, "redirect")
    const back = new URL(denied.kind === "redirect" ? denied.location : "")
      .searchParams
    assert.equal(back.get("error"), "access_denied")
    assert.equal(back.get("state"), "s1")
    assert.equal(back.get("code"), null)
    const again = await p.completeConsent(
      pending,
      "correct horse battery",
      true
    )
    assert.equal(again.kind === "error" && again.status, 400)
  })

  it("is refused to another client, and for another redirect or resource", async () => {
    const give = async () => {
      const s = await signIn()
      return {
        ...s,
        code: codeFrom(
          await s.p.completeConsent(s.pending, "correct horse battery", true)
        ),
      }
    }
    const a = await give()
    await assert.rejects(
      a.p.exchangeAuthorizationCode(a.other, a.code),
      /issued to another client/
    )
    await assert.rejects(
      a.p.exchangeAuthorizationCode(a.client, a.code),
      /invalid or expired/
    )
    const b = await give()
    await assert.rejects(
      b.p.exchangeAuthorizationCode(
        b.client,
        b.code,
        undefined,
        "https://evil.example/cb"
      ),
      /redirect_uri/
    )
    const c = await give()
    await assert.rejects(
      c.p.exchangeAuthorizationCode(
        c.client,
        c.code,
        undefined,
        CALLBACK,
        new URL("https://elsewhere.example/mcp")
      ),
      (err: Error) => err.constructor.name === "InvalidTargetError"
    )
    const d = await give()
    const tokens = await d.p.exchangeAuthorizationCode(
      d.client,
      d.code,
      undefined,
      CALLBACK
    )
    await assert.rejects(
      d.p.exchangeRefreshToken(d.client, tokens.refresh_token ?? "", ["more"]),
      /exceeds the original grant/
    )
    d.p.revokeAll()
    await assert.rejects(
      d.p.exchangeRefreshToken(d.client, tokens.refresh_token ?? ""),
      /already used|invalid/
    )
    await assert.rejects(d.p.verifyAccessToken(tokens.access_token))
  })
})

describe("a path or method the relay does not serve", () => {
  it("is answered 404 on both listeners, and /mcp takes only POST", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-relay-refusals-"))
    mkdirSync(join(dir, "credentials"), { mode: 0o700 })
    writeFileSync(
      join(dir, "credentials", "owner-passphrase-hash"),
      `scrypt$1024$8$1$${salt}$${key}\n`,
      { mode: 0o400 }
    )
    writeFileSync(
      join(dir, "credentials", "agent-token-hash"),
      `${"ab".repeat(32)}\n`,
      { mode: 0o400 }
    )
    const relay = createRelay(
      loadRelayConfig({
        MCP_RELAY_PUBLIC_URL: "https://relay.example.com",
        MCP_RELAY_AGENT_LISTEN: "127.0.0.1:0",
        MCP_RELAY_STATE_DIR: join(dir, "state"),
        MCP_RELAY_CREDENTIALS_DIR: join(dir, "credentials"),
      }),
      { store: new MemoryStateStore() }
    )
    const servers = [relay.publicApp, relay.agentApp].map((app) =>
      createServer(app)
    )
    try {
      const [open, agent] = await Promise.all(
        servers.map(
          (s) =>
            new Promise<number>((done) =>
              s.listen(0, "127.0.0.1", () =>
                done((s.address() as AddressInfo).port)
              )
            )
        )
      )
      const status = (port: number | undefined, path: string, method: string) =>
        new Promise<string>((done, failed) => {
          const headers = { host: "relay.example.com", connection: "close" }
          const req = request(
            { host: "127.0.0.1", port, path, method, headers },
            (res) => {
              res.resume()
              done(`${res.statusCode} ${res.headers.allow ?? ""}`.trim())
            }
          )
          req.on("error", failed)
          req.end()
        })
      assert.equal(await status(open, "/mcp", "DELETE"), "405 POST")
      assert.equal(await status(open, "/mcp", "GET"), "405 POST")
      assert.equal(await status(open, "/nothing", "GET"), "404")
      assert.equal(await status(open, "/agent/poll", "GET"), "404")
      assert.equal(await status(agent, "/authorize", "GET"), "401")
    } finally {
      for (const s of servers) s.close()
      relay.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("loading the configuration", () => {
  it("names the first setting or credential that is missing or unsafe", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-relay-refusals-"))
    try {
      const env: Record<string, string> = {
        MCP_RELAY_PUBLIC_URL: "https://relay.example.com",
      }
      const refused = (why: RegExp) =>
        assert.throws(() => loadRelayConfig(env), why)
      refused(/MCP_RELAY_AGENT_LISTEN is required/)
      env.MCP_RELAY_AGENT_LISTEN = "127.0.0.1:8788"
      refused(/MCP_RELAY_STATE_DIR .* is required/)
      env.STATE_DIRECTORY = join(dir, "state")
      refused(/MCP_RELAY_CREDENTIALS_DIR .* is required/)
      env.CREDENTIALS_DIRECTORY = dir
      refused(/cannot read credential "owner-passphrase-hash"/)
      writeFileSync(
        join(dir, "owner-passphrase-hash"),
        `scrypt$1024$8$1$${salt}$${key}\n`,
        { mode: 0o400 }
      )
      writeFileSync(join(dir, "agent-token-hash"), "not a digest\n", {
        mode: 0o400,
      })
      refused(/64 hex characters/)
      chmodSync(join(dir, "agent-token-hash"), 0o644 | 0o002)
      refused(/open to other users \(mode 646\)/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
