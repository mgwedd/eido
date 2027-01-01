import { createServer, type Server, type ServerResponse } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { askEnrolmentCode, askGateFacts } from "./control-socket.ts"

let dir: string
let socket: string
let server: Server
let reply: (response: ServerResponse) => void
let asked: string[]

/** Where a gate listens: a socket in the directory, or on Windows a pipe of the same name. */
const address = (name: string): string =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\${basename(dir)}-${name}`
    : join(dir, name)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "eido-control-"))
  socket = address("gate.sock")
  asked = []
  server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`)
    reply(response)
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})
const json =
  (status: number, body: unknown) =>
  (response: ServerResponse): void => {
    response.writeHead(status, { "content-type": "application/json" })
    response.end(JSON.stringify(body))
  }

describe("askGateFacts", () => {
  it("reads what the gate says", async () => {
    const facts = [{ check: "gmail.connection", code: "healthy" }]
    reply = json(200, { facts })
    expect(await askGateFacts(socket)).toEqual(facts)
    expect(asked).toEqual(["GET /health/facts"])
  })

  it.each([
    ["an older gate's refusal", json(404, { code: "not_found" })],
    ["another shape", json(200, { facts: [{ check: 1 }] })],
    [
      "something that is not JSON",
      (response: ServerResponse) => void response.end("<html>"),
    ],
    [
      "an answer without an end",
      (response: ServerResponse) => void response.end("x".repeat(300 * 1024)),
    ],
    ["silence", () => undefined],
  ])("takes %s for no answer", async (_name, answer) => {
    reply = answer
    expect(await askGateFacts(socket, 200)).toBeUndefined()
  })

  it("takes a gate that is not there for no answer", async () => {
    expect(await askGateFacts(address("none.sock"))).toBeUndefined()
  })
})

describe("askEnrolmentCode", () => {
  it("asks for one code, and passes on nothing that is not one", async () => {
    const code = {
      code: "ABCD-EFGH-JKMN-PQRS",
      expiresAt: "2026-01-01T00:10:00.000Z",
    }
    reply = json(201, code)
    expect(await askEnrolmentCode(socket)).toEqual(code)
    expect(asked).toEqual(["POST /enrolment-codes"])
    reply = json(200, code)
    expect(await askEnrolmentCode(socket)).toBeUndefined()
  })
})
