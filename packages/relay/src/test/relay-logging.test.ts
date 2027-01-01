import { describe, it, vi } from "vitest"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

import { parseAllowedClients } from "../relay/config.js"
import { AGENT_OFFLINE, AGENT_TIMEOUT, errorResponse } from "../relay/hub.js"
import { sha256 } from "../relay/crypto.js"
import {
  clientReply,
  createRelay,
  forwardFailureLine,
  transportErrorLine,
} from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"

const call: JSONRPCMessage = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: {
    name: "list_todos",
    arguments: { from: "inbox", secret: "my to-do title" },
  },
}

describe("relay log lines", () => {
  it("names the method and tool when the Mac is offline or slow, never the arguments", () => {
    const offline = forwardFailureLine(
      call,
      errorResponse(7, AGENT_OFFLINE, "Things host is not connected")
    )
    assert.equal(
      offline,
      "mcp tools/call (list_todos): Things host is not connected"
    )
    const slow = forwardFailureLine(
      call,
      errorResponse(7, AGENT_TIMEOUT, "Things host did not answer in time")
    )
    assert.equal(
      slow,
      "mcp tools/call (list_todos): Things host did not answer in time"
    )
    assert.ok(!(offline ?? "").includes("my to-do title"))
  })

  it("stays quiet for answers and for the Mac's own errors", () => {
    assert.equal(
      forwardFailureLine(call, {
        jsonrpc: "2.0",
        id: 7,
        result: { content: [] },
      }),
      undefined
    )
    assert.equal(
      forwardFailureLine(call, errorResponse(7, -32603, "osascript exited 1")),
      undefined
    )
    assert.equal(forwardFailureLine(call, undefined), undefined)
  })

  it("turns a tools/call the relay could not get answered into a failed tool result", () => {
    const offline = errorResponse(
      7,
      AGENT_OFFLINE,
      "Things host is not connected"
    )
    assert.deepEqual(clientReply(call, offline), {
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [{ type: "text", text: "Things host is not connected" }],
        isError: true,
      },
    })
    // Other methods, and the Mac's own errors, stay protocol errors.
    assert.equal(
      clientReply({ jsonrpc: "2.0", id: 7, method: "tools/list" }, offline),
      offline
    )
    const own = errorResponse(7, -32603, "osascript exited 1")
    assert.equal(clientReply(call, own), own)
  })

  it("notes agent requests with no token at most once an hour, and every wrong token", async () => {
    let now = 1_000_000
    const publicUrl = new URL("https://mac.example.ts.net")
    const relay = createRelay(
      {
        publicUrl,
        resourceUrl: new URL("/mcp", publicUrl),
        listen: { host: "127.0.0.1", port: 0 },
        agentListen: { host: "127.0.0.1", port: 0 },
        stateDir: "",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        trustProxy: "loopback",
        allowedClients: undefined,
        serviceName: "Things",
        consentPurpose: "use it",
        scope: "things",
        ownerPassphraseHash: "",
        agentTokenHash: sha256("agent"),
        accessTokenTtlSec: 60,
        refreshTokenTtlSec: 60,
        requestTimeoutMs: 1000,
        maxClients: 1,
      },
      { store: new MemoryStateStore(), now: () => now }
    )
    const server = createServer(relay.agentApp)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const lines: string[] = []
    const ask = async (authorization?: string) => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent/poll?wait=0`
      const res = await fetch(
        url,
        authorization ? { headers: { authorization } } : {}
      )
      await res.text()
      assert.equal(res.status, 401)
    }
    vi.spyOn(process.stderr, "write").mockImplementation(
      (chunk: string | Uint8Array) => (lines.push(String(chunk)), true)
    )
    try {
      for (let minute = 0; minute < 60; minute++, now += 60_000) await ask()
      await ask("Bearer not-a-real-token")
      await ask("Bearer not-a-real-token")
      await ask()
    } finally {
      vi.restoreAllMocks()
      server.closeAllConnections()
      server.close()
      relay.close()
    }
    assert.equal(lines.filter((l) => l.includes("no token")).length, 2)
    assert.equal(
      lines.filter((l) => l.includes("token is not accepted")).length,
      2
    )
    assert.doesNotMatch(lines.join(""), /not-a-real/)
  })

  it("answers the watchdog's look at the public port, and writes nothing for it", async () => {
    const publicUrl = new URL("https://mac.example.ts.net")
    const relay = createRelay(
      {
        publicUrl,
        resourceUrl: new URL("/mcp", publicUrl),
        listen: { host: "127.0.0.1", port: 0 },
        agentListen: { host: "127.0.0.1", port: 0 },
        stateDir: "",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        trustProxy: 1,
        allowedClients: parseAllowedClients("203.0.113.0/24"),
        serviceName: "Things",
        consentPurpose: "use it",
        scope: "things",
        ownerPassphraseHash: "",
        agentTokenHash: sha256("agent"),
        accessTokenTtlSec: 60,
        refreshTokenTtlSec: 60,
        requestTimeoutMs: 1000,
        maxClients: 1,
      },
      { store: new MemoryStateStore() }
    )
    const server = createServer(relay.publicApp)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const at = (path: string) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)
    const lines: string[] = []
    vi.spyOn(process.stderr, "write").mockImplementation(
      (chunk: string | Uint8Array) => (lines.push(String(chunk)), true)
    )
    try {
      // The page mmr_public_answers (deploy/macos/common.sh) asks for, by address.
      assert.equal((await at("/consent")).status, 403)
      assert.deepEqual(lines, [])
      // Why not any other page: this Mac is not on the allowlist, and that is logged.
      assert.equal((await at("/")).status, 403)
      assert.equal(lines.length, 1)
    } finally {
      vi.restoreAllMocks()
      server.closeAllConnections()
      server.close()
      relay.close()
    }
  })

  it("explains the protocol-version 400 as a fallback, and passes other errors through", () => {
    assert.equal(
      transportErrorLine(
        "Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25)"
      ),
      "mcp: client asked for protocol 2026-07-28, which this relay does not speak; answered 400 so it can fall back to an older one"
    )
    assert.equal(
      transportErrorLine("Parse error"),
      "mcp transport: Parse error"
    )
  })
})
