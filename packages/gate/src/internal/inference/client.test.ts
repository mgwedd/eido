import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { GateRequestError, GateUnavailableError } from "../client"
import { socketAddress } from "../test-fixtures"
import type { GateOutsideRequest } from "@eido/schemas"
import { RemoteInferenceError, createInferenceClient } from "./client"

// A stand-in for the gate's data-plane socket: it records the requests and answers as told.

type Seen = { method: string; path: string; body: string }

const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    servers.splice(0).map(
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

async function gate(answer: { status: number; body: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), "eido-ic-"))
  dirs.push(dir)
  const socketPath = socketAddress(dir, "g.sock")
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        path: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      })
      res.writeHead(answer.status, { "content-type": "application/json" })
      res.end(JSON.stringify(answer.body))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) =>
    server.listen(socketPath, () => resolve())
  )
  return { socketPath, seen }
}

const REQUEST: GateOutsideRequest = {
  party: "openai",
  question: "lorem-question",
  today: "2030-01-09",
  items: [
    {
      tag: "M1",
      area: "email",
      id: "message-1",
      addresses: [],
      matches: { topics: [], unjudged: [] },
      sensitive: false,
      names: [],
      text: "lorem-text",
      length: 10,
    },
  ],
}

const REPLY = {
  status: "answered",
  text: "lorem-reply",
  model: "example-model",
  standIns: [],
  inputTokens: 11,
  outputTokens: 7,
}

describe("the inference client", () => {
  it("sends the question and returns the answer", async () => {
    const { socketPath, seen } = await gate({ status: 200, body: REPLY })
    const reply = await createInferenceClient({ socketPath }).outside(REQUEST)
    expect(reply).toEqual(REPLY)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.method).toBe("POST")
    expect(seen[0]?.path).toBe("/inference/outside")
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual(REQUEST)
  }, 30_000)

  it("reads which providers have a key and a model", async () => {
    const body = {
      providers: [{ vendor: "openai", key: true, model: "example-model" }],
      ended: [],
    }
    const { socketPath, seen } = await gate({ status: 200, body })
    expect(await createInferenceClient({ socketPath }).capabilities()).toEqual(
      body
    )
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: "/inference/capabilities",
    })
  }, 30_000)

  it.each([
    [403, "remote_refused", "no_key"],
    [429, "remote_refused", "rate_limited"],
    [504, "remote_failed", "timeout"],
  ])(
    "rejects a %s %s %s with the gate's reason",
    async (status, code, reason) => {
      const { socketPath } = await gate({
        status,
        body: { code, reason, message: "lorem-message" },
      })
      const error = await createInferenceClient({ socketPath })
        .outside(REQUEST)
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(RemoteInferenceError)
      expect(error).toBeInstanceOf(GateRequestError)
      expect(error).toMatchObject({ status, code, reason })
    },
    30_000
  )

  it("rejects another gate error as a plain GateRequestError", async () => {
    const { socketPath } = await gate({
      status: 400,
      body: { code: "invalid_request", message: "lorem-message" },
    })
    const error = await createInferenceClient({ socketPath })
      .outside(REQUEST)
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GateRequestError)
    expect(error).not.toBeInstanceOf(RemoteInferenceError)
    expect(error).toMatchObject({ status: 400, code: "invalid_request" })
  }, 30_000)

  it("rejects a 200 reply that is not the schema's shape", async () => {
    const { socketPath } = await gate({
      status: 200,
      body: { ...REPLY, inputTokens: "eleven" },
    })
    await expect(
      createInferenceClient({ socketPath }).outside(REQUEST)
    ).rejects.toBeInstanceOf(GateRequestError)
  }, 30_000)

  it("drops the request when its caller stops, before or during the call", async () => {
    const closed: string[] = []
    const dir = mkdtempSync(join(tmpdir(), "eido-ic-"))
    dirs.push(dir)
    const socketPath = socketAddress(dir, "g.sock")
    const stop = new AbortController()
    const server = createServer((_req, res) => {
      res.on("close", () => closed.push("closed"))
      stop.abort()
    })
    servers.push(server)
    await new Promise<void>((resolve) =>
      server.listen(socketPath, () => resolve())
    )
    const client = createInferenceClient({ socketPath })
    await expect(
      client.outside(REQUEST, { signal: stop.signal })
    ).rejects.toBeInstanceOf(GateUnavailableError)
    await vi.waitFor(() => expect(closed).toEqual(["closed"]))
    await expect(
      client.outside(REQUEST, { signal: stop.signal })
    ).rejects.toBeInstanceOf(GateUnavailableError)
    expect(closed).toEqual(["closed"])
  }, 30_000)

  it("waits 150 s by default, longer than the 90 s the gate gives a call", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout")
    await createInferenceClient({
      socketPath: socketAddress("/nonexistent-eido-dir", "gate.sock"),
    })
      .outside(REQUEST)
      .catch(() => undefined)
    expect(spy.mock.calls[0]?.[0]).toBe(150_000)
  })

  it("uses the limit it is given", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout")
    await createInferenceClient({
      socketPath: socketAddress("/nonexistent-eido-dir", "gate.sock"),
      timeoutMs: 1234,
    })
      .capabilities()
      .catch(() => undefined)
    expect(spy.mock.calls[0]?.[0]).toBe(1234)
  })
})
