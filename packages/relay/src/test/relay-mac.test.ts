/**
 * The Mac-only layout (DECISIONS.md D-016): the relay runs on the Mac (in a
 * container; see relay-container.test.ts), Tailscale Funnel terminates TLS on
 * the Mac and proxies to the relay on loopback, and the agent
 * dials the agent listener on loopback too. These tests cover what that layout
 * adds over the Linux one:
 * owner-only credential and state files, a loopback agent link, and the
 * relay behind a local reverse proxy that keeps the public Host and sets
 * X-Forwarded-For (what tailscaled's serve proxy does).
 *
 * Nothing here runs Tailscale, launchd or macOS itself.
 */

import { afterAll as after, beforeAll as before, describe, it } from "vitest"
import assert from "node:assert/strict"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  createServer,
  request as httpRequest,
  type Server as HttpServer,
} from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  assertOwnerOnly,
  loadRelayConfig,
  type RelayConfig,
} from "../relay/config.js"
import { hashPassphrase, sha256, sha256Hex } from "../relay/crypto.js"
import { createRelay, type Relay } from "../relay/server.js"
import { FileStateStore, MemoryStateStore } from "../relay/store.js"
import { validateRelayUrl } from "../relay-transport.js"

const FUNNEL_HOST = "macbook.tail1234.ts.net"
const AGENT_TOKEN = "agent-token-for-tests-only"

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "relay-mac-test-"))
}

describe("relay on the Mac: file permissions", () => {
  const roots: string[] = []
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it("accepts private files and directories and refuses ones others can read or write", () => {
    const root = scratch()
    roots.push(root)
    const file = join(root, "f")
    writeFileSync(file, "x")

    chmodSync(file, 0o600)
    assertOwnerOnly(file, "file")
    chmodSync(file, 0o400)
    assertOwnerOnly(file, "file")
    // Group read stays allowed: systemd may hand credentials over that way.
    chmodSync(file, 0o440)
    assertOwnerOnly(file, "file")
    for (const loose of [0o604, 0o620, 0o644, 0o602]) {
      chmodSync(file, loose)
      assert.throws(() => assertOwnerOnly(file, "file"), /open to other users/)
    }

    const dir = join(root, "d")
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o700)
    assertOwnerOnly(dir, "dir")
    chmodSync(dir, 0o750)
    assertOwnerOnly(dir, "dir")
    chmodSync(dir, 0o755)
    assert.throws(() => assertOwnerOnly(dir, "dir"), /mode 755/)
    // Windows has no POSIX modes to check.
    assertOwnerOnly(dir, "dir", "win32")
  })

  it("loads a Mac-style config and refuses credential files every user can read", async () => {
    const root = scratch()
    roots.push(root)
    const creds = join(root, "credentials")
    mkdirSync(creds, { mode: 0o700 })
    const passFile = join(creds, "owner-passphrase-hash")
    const tokenFile = join(creds, "agent-token-hash")
    writeFileSync(
      passFile,
      `${await hashPassphrase("correct horse battery", { N: 1024, r: 8, p: 1 })}\n`,
      { mode: 0o400 }
    )
    writeFileSync(tokenFile, `${sha256Hex(AGENT_TOKEN)}\n`, { mode: 0o400 })

    const env = {
      THINGS_RELAY_PUBLIC_URL: `https://${FUNNEL_HOST}`,
      THINGS_RELAY_LISTEN: "127.0.0.1:8787",
      THINGS_RELAY_AGENT_LISTEN: "127.0.0.1:8788",
      THINGS_RELAY_STATE_DIR: join(root, "state"),
      THINGS_RELAY_CREDENTIALS_DIR: creds,
    }
    const config = loadRelayConfig(env)
    assert.equal(config.publicUrl.origin, `https://${FUNNEL_HOST}`)
    assert.equal(config.resourceUrl.href, `https://${FUNNEL_HOST}/mcp`)
    assert.deepEqual(config.agentListen, { host: "127.0.0.1", port: 8788 })
    assert.deepEqual(config.agentTokenHash, sha256(AGENT_TOKEN))

    chmodSync(tokenFile, 0o644)
    assert.throws(
      () => loadRelayConfig(env),
      /credential "agent-token-hash".*open to other users/
    )
    chmodSync(tokenFile, 0o400)
    chmodSync(passFile, 0o604)
    assert.throws(
      () => loadRelayConfig(env),
      /credential "owner-passphrase-hash".*open to other users/
    )
  })

  it("refuses a state directory that every user can read", () => {
    const root = scratch()
    roots.push(root)
    const fresh = join(root, "fresh")
    const store = new FileStateStore(fresh)
    store.save(store.load())

    const loose = join(root, "loose")
    mkdirSync(loose)
    chmodSync(loose, 0o755)
    assert.throws(
      () => new FileStateStore(loose),
      /relay state directory.*mode 755/
    )
  })

  it("lets the agent dial the relay on loopback over plain http, and nowhere else in the clear", () => {
    assert.equal(
      validateRelayUrl("http://127.0.0.1:8788").href,
      "http://127.0.0.1:8788/"
    )
    assert.throws(() => validateRelayUrl("http://192.168.1.20:8788"), /https/)
  })
})

/**
 * A stand-in for tailscaled's serve proxy: forwards to the relay on loopback,
 * keeps the incoming Host, sets (not appends) X-Forwarded-For to the client it
 * was told about and X-Forwarded-Proto to https.
 */
function proxied(
  port: number,
  opts: {
    method: string
    path: string
    host: string
    clientIp: string
    body?: string
  }
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: opts.method,
        path: opts.path,
        headers: {
          host: opts.host,
          "x-forwarded-for": opts.clientIp,
          "x-forwarded-host": opts.host,
          "x-forwarded-proto": "https",
          ...(opts.body
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(opts.body),
              }
            : {}),
        },
      },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (c: string) => (body += c))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on("error", reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

describe("relay on the Mac: behind Tailscale Funnel", () => {
  let server: HttpServer
  let relay: Relay
  let port: number

  before(async () => {
    server = createServer()
    port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve((server.address() as AddressInfo).port)
      )
    )
    const publicUrl = new URL(`https://${FUNNEL_HOST}`)
    const config: RelayConfig = {
      publicUrl,
      resourceUrl: new URL("/mcp", publicUrl),
      listen: { host: "127.0.0.1", port },
      agentListen: { host: "127.0.0.1", port: 0 },
      stateDir: "",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
      ownerPassphraseHash: await hashPassphrase("correct horse battery", {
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
    // Rate limits stay on here: the point is to see that they key on the
    // forwarded client address, not on tailscaled's loopback connection.
    relay = createRelay(config, { store: new MemoryStateStore() })
    server.on("request", relay.publicApp)
  })

  after(() => {
    relay.close()
    server.closeAllConnections()
    server.close()
  })

  it("serves its metadata under the Funnel hostname", async () => {
    const res = await proxied(port, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      host: FUNNEL_HOST,
      clientIp: "203.0.113.5",
    })
    assert.equal(res.status, 200)
    const meta = JSON.parse(res.body) as {
      resource: string
      authorization_servers: string[]
    }
    assert.equal(meta.resource, `https://${FUNNEL_HOST}/mcp`)
    assert.deepEqual(meta.authorization_servers, [`https://${FUNNEL_HOST}/`])
  })

  it("refuses a request whose Host is not the Funnel hostname", async () => {
    const res = await proxied(port, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      host: "other.tail1234.ts.net",
      clientIp: "203.0.113.5",
    })
    assert.equal(res.status, 403)
  })

  it("rate-limits each internet client separately, not everyone behind the proxy as one", async () => {
    // Registration allows 20 attempts per client per hour by default. Bad
    // bodies still count, and register nothing.
    const bad = JSON.stringify({ redirect_uris: ["https://evil.example/cb"] })
    const statuses: number[] = []
    for (let i = 0; i < 21; i++) {
      const res = await proxied(port, {
        method: "POST",
        path: "/register",
        host: FUNNEL_HOST,
        clientIp: "203.0.113.5",
        body: bad,
      })
      statuses.push(res.status)
    }
    assert.ok(
      statuses.slice(0, 20).every((s) => s === 400),
      `first 20: ${statuses.join(",")}`
    )
    assert.equal(statuses[20], 429)

    const other = await proxied(port, {
      method: "POST",
      path: "/register",
      host: FUNNEL_HOST,
      clientIp: "198.51.100.7",
      body: bad,
    })
    assert.equal(other.status, 400)
  })
})
