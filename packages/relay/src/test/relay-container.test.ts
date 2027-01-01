/**
 * The container layout (DECISIONS.md D-016): the relay runs in a hardened
 * container on the Mac, Tailscale Funnel ends TLS on the Mac and forwards to
 * the container's port published on 127.0.0.1, and the agent dials the
 * agent port the same way. These tests cover what that layout adds: binding
 * a named interface inside the container, trusting exactly one proxy hop,
 * and an optional allowlist of client addresses (Anthropic's outbound
 * ranges) that leaves the owner's browser pages open.
 *
 * Nothing here runs a container runtime, Tailscale or macOS.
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
  interfaceAddress,
  loadRelayConfig,
  normalizeAddress,
  parseAllowedClients,
  parseListen,
  parseTrustProxy,
  type InterfaceTable,
  type RelayConfig,
} from "../relay/config.js"
import { hashPassphrase, sha256, sha256Hex } from "../relay/crypto.js"
import { createRelay, type Relay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"

const FUNNEL_HOST = "macbook.tail1234.ts.net"
const AGENT_TOKEN = "agent-token-for-tests-only"
const ANTHROPIC = "160.79.104.0/21,153.61.208.0/20"

const FAKE_TABLE: InterfaceTable = {
  lo: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    },
  ],
  eth0: [
    {
      address: "fe80::1",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "02:42:ac:11:00:02",
      internal: false,
      cidr: "fe80::1/64",
      scopeid: 2,
    },
    {
      address: "172.18.0.2",
      netmask: "255.255.0.0",
      family: "IPv4",
      mac: "02:42:ac:11:00:02",
      internal: false,
      cidr: "172.18.0.2/16",
    },
  ],
  v6only: [
    {
      address: "fd00::2",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "02:42:ac:11:00:03",
      internal: false,
      cidr: "fd00::2/64",
      scopeid: 0,
    },
  ],
}

describe("listen addresses by interface name", () => {
  it("binds the interface's IPv4 address", () => {
    assert.deepEqual(parseListen("@eth0:8787", "L", FAKE_TABLE), {
      host: "172.18.0.2",
      port: 8787,
    })
    assert.equal(interfaceAddress("lo", "L", FAKE_TABLE), "127.0.0.1")
  })

  it("resolves a real interface on this machine", () => {
    // Every Linux and macOS host has a loopback interface; its name differs.
    const name = process.platform === "darwin" ? "lo0" : "lo"
    assert.deepEqual(parseListen(`@${name}:0`, "L"), {
      host: "127.0.0.1",
      port: 0,
    })
  })

  it("refuses an unknown interface, one with no IPv4, and odd names", () => {
    assert.throws(
      () => parseListen("@wlan9:8787", "L", FAKE_TABLE),
      /no network interface "wlan9"/
    )
    assert.throws(
      () => parseListen("@v6only:8787", "L", FAKE_TABLE),
      /no IPv4 address/
    )
    assert.throws(
      () => parseListen("@eth0;rm:8787", "L", FAKE_TABLE),
      /expected host:port/
    )
    assert.throws(
      () => parseListen("@:8787", "L", FAKE_TABLE),
      /expected host:port/
    )
  })

  it("still refuses wildcards and hostnames", () => {
    assert.throws(() => parseListen("0.0.0.0:8787", "L"), /every interface/)
    assert.throws(() => parseListen("localhost:8787", "L"), /IP address/)
  })
})

describe("trust proxy setting", () => {
  it("defaults to loopback", () => {
    assert.equal(parseTrustProxy(undefined), "loopback")
  })

  it("takes a small hop count, keywords, IPs and CIDRs", () => {
    assert.equal(parseTrustProxy("1"), 1)
    assert.equal(parseTrustProxy(" 2 "), 2)
    assert.equal(
      parseTrustProxy("loopback, 172.16.0.0/12"),
      "loopback,172.16.0.0/12"
    )
    assert.equal(parseTrustProxy("uniquelocal"), "uniquelocal")
  })

  it("refuses trusting every hop, zero hops, many hops and garbage", () => {
    for (const bad of [
      "true",
      "0",
      "4",
      "*",
      "example.com",
      "10.0.0.0/x",
      "",
    ]) {
      assert.throws(() => parseTrustProxy(bad), /MCP_RELAY_TRUST_PROXY/, bad)
    }
  })
})

describe("client allowlist", () => {
  it("is off when unset or blank", () => {
    assert.equal(parseAllowedClients(undefined), undefined)
    assert.equal(parseAllowedClients("  "), undefined)
  })

  it("allows Anthropic's ranges, including IPv4-mapped addresses, and nothing else", () => {
    const list = parseAllowedClients(ANTHROPIC)
    assert.ok(list)
    assert.deepEqual(list.entries, ["160.79.104.0/21", "153.61.208.0/20"])
    assert.ok(list.allows("160.79.104.10"))
    assert.ok(list.allows("160.79.111.255"))
    assert.ok(list.allows("::ffff:153.61.223.1"))
    assert.ok(!list.allows("160.79.112.0"))
    assert.ok(!list.allows("203.0.113.5"))
    assert.ok(!list.allows("::1"))
    assert.ok(!list.allows(undefined))
    assert.ok(!list.allows("not-an-ip"))
  })

  it("takes single addresses and IPv6", () => {
    const list = parseAllowedClients("198.51.100.7, 2001:db8::/32")
    assert.ok(list)
    assert.ok(list.allows("198.51.100.7"))
    assert.ok(!list.allows("198.51.100.8"))
    assert.ok(list.allows("2001:db8::42"))
  })

  it("refuses everyone-ranges and garbage", () => {
    assert.throws(() => parseAllowedClients("0.0.0.0/0"), /allows everyone/)
    assert.throws(() => parseAllowedClients("::/0"), /allows everyone/)
    assert.throws(() => parseAllowedClients("160.79.104.0/33"), /bad prefix/)
    assert.throws(
      () => parseAllowedClients("anthropic.com"),
      /not an IP or CIDR/
    )
  })

  it("normalizes mapped addresses only", () => {
    assert.equal(normalizeAddress("::ffff:10.1.2.3"), "10.1.2.3")
    assert.equal(normalizeAddress("::1"), "::1")
  })
})

describe("container environment", () => {
  it("loads the settings the container's compose file passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-ctr-"))
    try {
      const creds = join(dir, "credentials")
      mkdirSync(creds, { mode: 0o700 })
      const pass = join(creds, "owner-passphrase-hash")
      const tok = join(creds, "agent-token-hash")
      writeFileSync(
        pass,
        await hashPassphrase("correct horse battery", { N: 1024, r: 8, p: 1 })
      )
      writeFileSync(tok, sha256Hex(AGENT_TOKEN))
      chmodSync(pass, 0o400)
      chmodSync(tok, 0o400)
      const name = process.platform === "darwin" ? "lo0" : "lo"
      const config = loadRelayConfig({
        MCP_RELAY_PUBLIC_URL: `https://${FUNNEL_HOST}`,
        MCP_RELAY_LISTEN: `@${name}:8787`,
        MCP_RELAY_AGENT_LISTEN: `@${name}:8788`,
        MCP_RELAY_STATE_DIR: join(dir, "state"),
        MCP_RELAY_CREDENTIALS_DIR: creds,
        MCP_RELAY_TRUST_PROXY: "1",
        MCP_RELAY_ALLOWED_CLIENTS: ANTHROPIC,
      })
      assert.deepEqual(config.listen, { host: "127.0.0.1", port: 8787 })
      assert.equal(config.trustProxy, 1)
      assert.ok(config.allowedClients?.allows("160.79.104.1"))
      assert.throws(
        () =>
          loadRelayConfig({
            MCP_RELAY_PUBLIC_URL: `https://${FUNNEL_HOST}`,
            MCP_RELAY_AGENT_LISTEN: "127.0.0.1:8788",
            MCP_RELAY_STATE_DIR: join(dir, "state"),
            MCP_RELAY_CREDENTIALS_DIR: creds,
            MCP_RELAY_TRUST_PROXY: "true",
          }),
        /MCP_RELAY_TRUST_PROXY/
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function forwarded(
  port: number,
  opts: {
    method: string
    path: string
    xff: string
    body?: string
    contentType?: string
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
          host: FUNNEL_HOST,
          "x-forwarded-for": opts.xff,
          "x-forwarded-proto": "https",
          ...(opts.body
            ? {
                "content-type": opts.contentType ?? "application/json",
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

describe("relay in the container: one trusted hop and Anthropic's ranges", () => {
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
      trustProxy: 1,
      allowedClients: parseAllowedClients(ANTHROPIC),
      serviceName: "Things",
      consentPurpose: "read and change your Things to-dos",
      scope: "things",
    }
    relay = createRelay(config, { store: new MemoryStateStore() })
    server.on("request", relay.publicApp)
  })

  after(() => {
    relay.close()
    server.closeAllConnections()
    server.close()
  })

  it("serves Anthropic's servers", async () => {
    const res = await forwarded(port, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      xff: "160.79.104.10",
    })
    assert.equal(res.status, 200)
  })

  it("refuses everyone else on the machine-facing routes", async () => {
    for (const [method, path] of [
      ["GET", "/.well-known/oauth-authorization-server"],
      ["POST", "/register"],
      ["POST", "/token"],
      ["POST", "/TOKEN"],
      ["POST", "/mcp"],
      ["GET", "/authorize/../token"],
    ] as const) {
      const res = await forwarded(port, {
        method,
        path,
        xff: "203.0.113.5",
        body: method === "POST" ? "{}" : undefined,
      })
      assert.equal(res.status, 403, `${method} ${path}`)
      assert.equal(res.body, "Forbidden")
    }
  })

  it("keys on the address Tailscale wrote, so a caller cannot prepend a trusted one", async () => {
    // tailscaled overwrites X-Forwarded-For; were a caller's value to survive,
    // it would come first and the proxy's own last. One hop reads the last.
    const res = await forwarded(port, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      xff: "160.79.104.10, 203.0.113.5",
    })
    assert.equal(res.status, 403)
  })

  it("leaves the owner's sign-in pages open from anywhere", async () => {
    const authorize = await forwarded(port, {
      method: "GET",
      path: "/authorize?client_id=nope",
      xff: "203.0.113.5",
    })
    assert.notEqual(authorize.status, 403)
    const consent = await forwarded(port, {
      method: "POST",
      path: "/consent",
      xff: "203.0.113.5",
      body: "pending=nope&passphrase=x&decision=allow",
      contentType: "application/x-www-form-urlencoded",
    })
    assert.notEqual(consent.body, "Forbidden")
    assert.ok(
      consent.status >= 400 && consent.status < 500,
      `consent ${consent.status}`
    )
  })
})
