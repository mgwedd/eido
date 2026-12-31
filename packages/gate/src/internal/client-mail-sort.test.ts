import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"
import type { GateMailEntries, GateMailSortList } from "@eido/schemas"
import { createMailSortClient, createProtonMailClient } from "./client"
import { socketAddress } from "./test-fixtures"

// The two calls core makes to clear an inbox, against a server that records them.

let dir: string
let server: Server
let socketPath: string
let requests: { line: string; body: string }[]
let answer: { status: number; body: unknown }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "eido-sort-"))
  socketPath = socketAddress(dir, "gate.sock")
  requests = []
  server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      requests.push({
        line: `${request.method ?? ""} ${request.url ?? ""}`,
        body: Buffer.concat(chunks).toString("utf8"),
      })
      response.writeHead(answer.status, { "content-type": "application/json" })
      response.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
})
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

const page: GateMailEntries = {
  uidValidity: "7",
  entries: [
    {
      uid: 3,
      id: "pm-3==",
      messageId: null,
      from: "ada@example.com",
      date: null,
      seen: true,
      starred: false,
    },
  ],
  next: null,
}
const list: GateMailSortList = {
  connector: "proton-mail",
  uidValidity: "7",
  groups: [{ messages: [{ id: "pm-3==", from: "ada@example.com", uid: 3 }] }],
}

test("a folder's entries are asked for from a UID on, and checked", async () => {
  const client = createProtonMailClient({ socketPath })
  answer = { status: 200, body: page }
  expect(await client.listEntries("Labels/Größe", 3, 500)).toEqual(page)
  expect(requests).toEqual([
    {
      line: "GET /mail/proton/folders/Labels%2FGr%C3%B6%C3%9Fe/entries?fromUid=3&limit=500",
      body: "",
    },
  ])
  answer = { status: 200, body: { ...page, entries: [{ uid: 3 }] } }
  await expect(client.listEntries("INBOX", 1, 500)).rejects.toMatchObject({
    code: "bad_response",
  })
})

test("a list is handed over as it is, and its hash comes back", async () => {
  const client = createMailSortClient({ socketPath })
  const saved = { listSha256: "ab".repeat(32), count: 1 }
  answer = { status: 201, body: saved }
  expect(await client.saveList(list)).toEqual(saved)
  expect(requests).toEqual([
    { line: "POST /mail/sort/lists", body: JSON.stringify(list) },
  ])
  answer = {
    status: 400,
    body: { code: "invalid_request", message: "a message is named twice" },
  }
  await expect(client.saveList(list)).rejects.toMatchObject({
    status: 400,
    code: "invalid_request",
  })
})
