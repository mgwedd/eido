import { mkdtempSync, rmSync } from "node:fs"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assistantLink } from "./assistant-link"
import { CONTROL_SOCKET_ENV } from "./enrol-code"
import { ASSISTANT_TOKEN_KEY, tokenSha256 } from "./internal/assistant/link"
import { close, createGateServer, listen } from "./internal/http"
import { controlHandler } from "./internal/routes"
import { setup, socketAddress } from "./internal/test-fixtures"
import type { Setup } from "./internal/test-fixtures"
import { InMemoryVault } from "./internal/vault/vault"

let dir: string
let s: Setup
let server: Server
let socket: string
let vault: InMemoryVault
let out: string[]
let err: string[]
const output = {
  out: (line: string) => out.push(line),
  err: (line: string) => err.push(line),
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "eido-assistant-link-"))
  socket = socketAddress(dir, "control.sock")
  s = setup()
  vault = new InMemoryVault()
  out = []
  err = []
  server = createGateServer(
    "control",
    controlHandler(
      () => ({ db: s.db, policy: s.policy, vault }),
      () => new Date("2026-12-12T08:00:00.000Z")
    ),
    () => undefined
  )
  await listen(server, socket, 0o600)
})

afterEach(async () => {
  if (server.listening) await close(server)
  s.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

describe("assistant-link", () => {
  it("prints only the hash of the token the gate now keeps", async () => {
    expect(await assistantLink({ [CONTROL_SOCKET_ENV]: socket }, output)).toBe(
      0
    )
    const token = await vault.get(ASSISTANT_TOKEN_KEY)
    if (token === undefined) throw new Error("no token stored")
    expect(out).toEqual([tokenSha256(token)])
    expect([...out, ...err].join("\n")).not.toContain(token)
  })

  it("exits 2 when the control socket is not configured", async () => {
    expect(await assistantLink({ [CONTROL_SOCKET_ENV]: "" }, output)).toBe(2)
    expect(await assistantLink({}, output)).toBe(2)
    expect(err).toEqual([
      `${CONTROL_SOCKET_ENV} is not set`,
      `${CONTROL_SOCKET_ENV} is not set`,
    ])
    expect(out).toEqual([])
  })

  it("exits 1 when the gate is not running", async () => {
    await close(server)
    expect(await assistantLink({ [CONTROL_SOCKET_ENV]: socket }, output)).toBe(
      1
    )
    expect(out).toEqual([])
  })
})
