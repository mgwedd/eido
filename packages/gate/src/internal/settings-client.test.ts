import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { GateSettingsView } from "@eido/schemas"
import { afterEach, describe, expect, test } from "vitest"
import { GateRequestError, createSettingsClient } from "./client"
import { socketAddress } from "./test-fixtures"

type Seen = { method: string; path: string; body: string }
type Handler = (seen: Seen, res: ServerResponse) => void

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A data-plane listener on a Unix socket that records each request and answers with `handle`. */
async function gate(handle: Handler) {
  const dir = mkdtempSync(join(tmpdir(), "settings-client-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = socketAddress(dir, "gate.sock")
  const seen: Seen[] = []
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const entry: Seen = {
        method: req.method ?? "",
        path: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      }
      seen.push(entry)
      handle(entry, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  )
  return { socketPath, seen }
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

const VIEW: GateSettingsView = {
  connectors: [{ name: "mail", enabled: true, health: "healthy" }],
  permissions: { tiers: [], forbiddenKinds: [] },
  devices: [
    { kind: "passkey", createdAt: "2026-01-02T03:04:05.000Z", revoked: false },
  ],
  pushSubscriptions: 1,
  tools: { tools: [] },
}
const REQUEST_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"

const unix = process.platform === "win32" ? describe.skip : describe

unix("createSettingsClient", () => {
  test("reads the view and the tool limits, and posts a tool-call audit row", async () => {
    const { socketPath, seen } = await gate((entry, res) => {
      if (entry.path === "/settings") json(res, 200, VIEW)
      else if (entry.path === "/settings/tools")
        json(res, 200, {
          tools: [{ name: "docs", enabled: false, approval: "none" }],
        })
      else json(res, 201, { seq: 7 })
    })
    const client = createSettingsClient({ socketPath })
    expect(await client.view()).toEqual(VIEW)
    expect(await client.tools()).toEqual({
      tools: [{ name: "docs", enabled: false, approval: "none" }],
    })
    expect(
      await client.recordToolCall({
        tool: "docs",
        outcome: "ok",
        requestId: REQUEST_ID,
      })
    ).toEqual({ seq: 7 })
    expect(seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/settings"],
      ["GET", "/settings/tools"],
      ["POST", "/audit/tool-call"],
    ])
    expect(JSON.parse(seen[2]?.body ?? "")).toEqual({
      tool: "docs",
      outcome: "ok",
      requestId: REQUEST_ID,
    })
  })

  test("reads the stack settings and rejects a row that carries a field outside the contract", async () => {
    const stack = {
      file: true,
      settings: [{ key: "EIDO_EDGE_PORT", set: true, value: "8443" }],
    }
    const good = await gate((_entry, res) => json(res, 200, stack))
    expect(
      await createSettingsClient({ socketPath: good.socketPath }).stack()
    ).toEqual(stack)
    expect(good.seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/settings/stack"],
    ])
    const leaky = await gate((_entry, res) =>
      json(res, 200, {
        ...stack,
        settings: [{ ...stack.settings[0], path: "/Users/x/stack.env" }],
      })
    )
    await expect(
      createSettingsClient({ socketPath: leaky.socketPath }).stack()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("reads the model profiles and rejects a profile that carries a field outside the contract", async () => {
    const models = {
      active: "default",
      profiles: [
        {
          id: "default",
          sizeBytes: 1,
          disk: "present",
          verified: true,
          origin: "lock",
          isDefault: true,
        },
      ],
    }
    const good = await gate((_entry, res) => json(res, 200, models))
    expect(
      await createSettingsClient({ socketPath: good.socketPath }).models()
    ).toEqual(models)
    expect(good.seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/settings/models"],
    ])
    const leaky = await gate((_entry, res) =>
      json(res, 200, {
        ...models,
        profiles: [{ ...models.profiles[0], path: "/Users/x/m.gguf" }],
      })
    )
    await expect(
      createSettingsClient({ socketPath: leaky.socketPath }).models()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("reads the inference capabilities and rejects a reply that carries a key", async () => {
    const capabilities = {
      remoteEligibleKinds: ["digest.summarize"],
      vendors: ["anthropic"],
      protonMailVendors: [],
      keys: [{ vendor: "anthropic", set: true }],
      maxBuckets: 16,
      maxEscalationSteps: 2,
    }
    const good = await gate((_entry, res) => json(res, 200, capabilities))
    expect(
      await createSettingsClient({
        socketPath: good.socketPath,
      }).inferenceCapabilities()
    ).toEqual(capabilities)
    expect(good.seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/inference/capabilities"],
    ])
    const leaky = await gate((_entry, res) =>
      json(res, 200, {
        ...capabilities,
        keys: [{ vendor: "anthropic", set: true, key: "PLANTED" }],
      })
    )
    await expect(
      createSettingsClient({
        socketPath: leaky.socketPath,
      }).inferenceCapabilities()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("reads the web session key and rejects a reply that is not a raw Ed25519 key", async () => {
    const key = { publicKey: "A".repeat(43) }
    const good = await gate((_entry, res) => json(res, 200, key))
    expect(
      await createSettingsClient({
        socketPath: good.socketPath,
      }).webSessionKey()
    ).toEqual(key)
    expect(good.seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/web-session/key"],
    ])
    const short = await gate((_entry, res) =>
      json(res, 200, { publicKey: "AAAA" })
    )
    await expect(
      createSettingsClient({ socketPath: short.socketPath }).webSessionKey()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("asks whether a web session still runs", async () => {
    const good = await gate((_entry, res) => json(res, 200, { live: false }))
    expect(
      await createSettingsClient({
        socketPath: good.socketPath,
      }).webSessionLive("a.b.c")
    ).toEqual({ live: false })
    expect(good.seen).toMatchObject([
      { method: "POST", path: "/web-session/live" },
    ])
  })

  test("rejects a view that carries a field outside the contract", async () => {
    const { socketPath } = await gate((_entry, res) =>
      json(res, 200, {
        ...VIEW,
        connectors: [
          { ...VIEW.connectors[0], accountEmail: "a@example.invalid" },
        ],
      })
    )
    await expect(
      createSettingsClient({ socketPath }).view()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("rejects when the gate does not write the audit row, so the call fails closed", async () => {
    const { socketPath } = await gate((_entry, res) =>
      json(res, 400, {
        code: "invalid_request",
        message: "the body is not a tool call audit entry",
      })
    )
    await expect(
      createSettingsClient({ socketPath }).recordToolCall({
        tool: "docs",
        outcome: "ok",
        requestId: REQUEST_ID,
      })
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" })
  })
})
