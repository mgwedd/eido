import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  GateRequestError,
  GateUnavailableError,
  createMessagesClient,
} from "../client"
import { socketAddress } from "../test-fixtures"
import { CHAT_A, textMessage } from "./fake-messages-reader.test-support"

type Seen = { method: string; path: string; body: unknown }
type Handler = (seen: Seen, res: ServerResponse) => void

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A data-plane listener on a Unix socket that records each request and answers with `handle`. */
async function gate(handle: Handler) {
  const dir = mkdtempSync(join(tmpdir(), "messages-client-"))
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
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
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

const PAGE = {
  choice: "a".repeat(64),
  conversations: [CHAT_A],
  messages: [textMessage(3, CHAT_A, "invented text")],
  nextCursor: { rowid: 3, changedAt: "8" },
  more: false,
}

const unix = process.platform === "win32" ? describe.skip : describe

unix("createMessagesClient", () => {
  test("posts sync and present to the data plane and returns the parsed replies", async () => {
    const { socketPath, seen } = await gate((entry, res) => {
      if (entry.path === "/messages/sync") json(res, 200, PAGE)
      else json(res, 200, { present: ["msg-3"] })
    })
    const client = createMessagesClient({ socketPath })
    expect(await client.sync({ cursor: null, limit: 25 })).toEqual(PAGE)
    expect(await client.present({ guids: ["msg-3", "msg-4"] })).toEqual({
      present: ["msg-3"],
    })
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/messages/sync",
        body: { cursor: null, limit: 25 },
      },
      {
        method: "POST",
        path: "/messages/present",
        body: { guids: ["msg-3", "msg-4"] },
      },
    ])
  })

  test("asks who the open conversations are with, naming none of them", async () => {
    const people = [
      {
        conversation: CHAT_A,
        group: false,
        title: null,
        service: "iMessage",
        participants: [{ handle: "ada@example.invalid", name: "Ada Example" }],
      },
    ]
    const { socketPath, seen } = await gate((_entry, res) =>
      json(res, 200, { people, names: "known" })
    )
    expect(await createMessagesClient({ socketPath }).people()).toEqual({
      people,
      names: "known",
    })
    expect(seen).toEqual([
      { method: "POST", path: "/messages/people", body: {} },
    ])
  })

  test("rejects people without a word on whether their names are known", async () => {
    const { socketPath } = await gate((_entry, res) =>
      json(res, 200, { people: [] })
    )
    await expect(
      createMessagesClient({ socketPath }).people()
    ).rejects.toBeInstanceOf(GateRequestError)
  })

  test("rejects a reply outside the contract", async () => {
    const { socketPath } = await gate((_entry, res) =>
      json(res, 200, { ...PAGE, more: "no" })
    )
    const client = createMessagesClient({ socketPath })
    await expect(
      client.sync({ cursor: null, limit: 25 })
    ).rejects.toBeInstanceOf(GateRequestError)
    await expect(client.present({ guids: ["msg-1"] })).rejects.toBeInstanceOf(
      GateRequestError
    )
    await expect(client.people()).rejects.toBeInstanceOf(GateRequestError)
  })

  test("passes the gate's refusal through with its status and code", async () => {
    const { socketPath } = await gate((_entry, res) =>
      json(res, 503, {
        code: "unavailable",
        message: "the Messages reader is not configured",
      })
    )
    const client = createMessagesClient({ socketPath })
    await expect(
      client.sync({ cursor: null, limit: 25 })
    ).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    })
  })

  test("a sync's own timeout overrides the client's", async () => {
    const { socketPath } = await gate(() => undefined)
    const client = createMessagesClient({ socketPath, timeoutMs: 60_000 })
    const started = Date.now()
    await expect(
      client.sync({ cursor: null, limit: 25 }, { timeoutMs: 50 })
    ).rejects.toBeInstanceOf(GateUnavailableError)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
