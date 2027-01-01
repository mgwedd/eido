/**
 * cli.ts, run in this process with its terminal, arguments and exit stood in
 * for: what each command prints, refuses and how it ends.
 */

import { afterEach, describe, it, vi } from "vitest"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { sha256Hex, verifyPassphrase } from "../relay/crypto.js"

const realStdin = Object.getOwnPropertyDescriptor(process, "stdin")
const realArgv = process.argv
const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.argv = realArgv
  if (realStdin) Object.defineProperty(process, "stdin", realStdin)
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A stand-in keyboard: a pipe, or a terminal when `tty`. */
function keyboard(tty: boolean): PassThrough & { raw: boolean[] } {
  const raw: boolean[] = []
  const input = Object.assign(new PassThrough(), {
    isTTY: tty,
    raw,
    setRawMode: (on: boolean) => void raw.push(on),
  })
  Object.defineProperty(process, "stdin", { value: input, configurable: true })
  return input
}

async function run(...args: string[]) {
  const out = { stdout: "", stderr: "", exits: [] as number[] }
  vi.spyOn(process.stdout, "write").mockImplementation(
    (s) => ((out.stdout += String(s)), true)
  )
  vi.spyOn(process.stderr, "write").mockImplementation(
    (s) => ((out.stderr += String(s)), true)
  )
  vi.spyOn(process, "exit").mockImplementation(
    (code) => void out.exits.push(Number(code)) as never
  )
  process.argv = ["node", "mcp-relay", ...args]
  vi.resetModules()
  await import("../relay/cli.js")
  return out
}

const until = (done: () => boolean) =>
  vi.waitFor(() => assert.ok(done()), { timeout: 10_000 })

describe("mcp-relay", () => {
  it("prints its usage and exits 2 for an unknown command", async () => {
    // exit() does not return for real, so the stand-in must not either.
    let said = ""
    vi.spyOn(process.stderr, "write").mockImplementation(
      (s) => ((said += String(s)), true)
    )
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`)
    })
    process.argv = ["node", "mcp-relay", "sevre"]
    vi.resetModules()
    await assert.rejects(import("../relay/cli.js"), /exit 2/)
    assert.equal(said, "usage: mcp-relay serve | hash-passphrase\n")
  })
})

describe("mcp-relay hash-passphrase", () => {
  it("hashes the piped passphrase and prints nothing but the hash", async () => {
    const input = keyboard(false)
    const out = await run("hash-passphrase")
    input.end("correct horse battery\r\n")
    await until(() => out.stdout !== "")
    assert.equal(
      await verifyPassphrase("correct horse battery", out.stdout.trim()),
      true
    )
    assert.equal(out.stderr, "")
  })

  it("refuses fewer than 12 characters", async () => {
    const input = keyboard(false)
    const out = await run("hash-passphrase")
    input.end("short\n")
    await until(() => out.exits.length > 0)
    assert.deepEqual(out.exits, [1])
    assert.equal(
      out.stderr,
      "mcp-relay: use a passphrase of at least 12 characters\n"
    )
    assert.equal(out.stdout, "")
  })

  it("asks twice on a terminal, applies backspace and leaves echo on", async () => {
    const input = keyboard(true)
    const out = await run("hash-passphrase")
    input.write("correct horsx\u007fe battery\r")
    await until(() => out.stderr.includes("Again: "))
    input.write("correct horse battery\r")
    await until(() => out.stdout !== "")
    assert.equal(
      await verifyPassphrase("correct horse battery", out.stdout.trim()),
      true
    )
    assert.deepEqual(input.raw, [true, false, true, false])
    assert.doesNotMatch(out.stderr, /horse/)
  })

  it("refuses two entries that differ", async () => {
    const input = keyboard(true)
    const out = await run("hash-passphrase")
    input.write("correct horse battery\r")
    await until(() => out.stderr.includes("Again: "))
    input.write("correct horse staple\r")
    await until(() => out.exits.length > 0)
    assert.equal(out.stdout, "")
    assert.match(out.stderr, /did not match/)
  })

  it("stops at Ctrl-C and turns echo back on", async () => {
    const input = keyboard(true)
    const out = await run("hash-passphrase")
    input.write("corr\u0003")
    await until(() => out.exits.length > 0)
    assert.deepEqual(input.raw, [true, false])
    assert.match(out.stderr, /mcp-relay: cancelled/)
    assert.equal(out.stdout, "")
  })
})

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => done(port))
    })
  })

describe("mcp-relay serve", () => {
  async function configured(): Promise<{
    publicPort: number
    agentPort: number
  }> {
    const dir = mkdtempSync(join(tmpdir(), "mcp-relay-cli-"))
    dirs.push(dir)
    mkdirSync(join(dir, "credentials"), { mode: 0o700 })
    const hash =
      "scrypt$1024$8$1$c2FsdHNhbHRzYWx0c2FsdA$" +
      Buffer.alloc(32).toString("base64url")
    writeFileSync(
      join(dir, "credentials", "owner-passphrase-hash"),
      `${hash}\n`,
      { mode: 0o400 }
    )
    writeFileSync(
      join(dir, "credentials", "agent-token-hash"),
      `${sha256Hex("agent-token-for-tests-only")}\n`,
      { mode: 0o400 }
    )
    const [publicPort, agentPort] = [await freePort(), await freePort()]
    vi.stubEnv("MCP_RELAY_PUBLIC_URL", "https://mac.example.ts.net")
    vi.stubEnv("MCP_RELAY_LISTEN", `127.0.0.1:${publicPort}`)
    vi.stubEnv("MCP_RELAY_AGENT_LISTEN", `127.0.0.1:${agentPort}`)
    vi.stubEnv("MCP_RELAY_STATE_DIR", join(dir, "state"))
    vi.stubEnv("MCP_RELAY_CREDENTIALS_DIR", join(dir, "credentials"))
    return { publicPort, agentPort }
  }

  it("listens on both ports and closes both on SIGTERM", async () => {
    const { publicPort, agentPort } = await configured()
    const handlers = new Map<string | symbol, () => void>()
    vi.spyOn(process, "on").mockImplementation(
      (signal, handler) => (
        handlers.set(signal, handler as () => void),
        process
      )
    )
    const out = await run("serve")
    await until(() => out.stderr.includes("agent on"))
    assert.equal(
      out.stderr,
      `mcp-relay: public https://mac.example.ts.net on 127.0.0.1:${publicPort}, agent on 127.0.0.1:${agentPort}\n`
    )
    const poll = () =>
      fetch(`http://127.0.0.1:${agentPort}/agent/poll?wait=0`, {
        headers: { connection: "close" },
      })
    assert.equal((await poll()).status, 401)

    vi.useFakeTimers({ toFake: ["setTimeout"] })
    handlers.get("SIGTERM")?.()
    vi.advanceTimersByTime(2000)
    vi.useRealTimers()
    assert.deepEqual(out.exits, [0])
    await assert.rejects(poll())
    await assert.rejects(fetch(`http://127.0.0.1:${publicPort}/`))
  })

  it("says why and exits 1 when a port is taken", async () => {
    const { agentPort } = await configured()
    const holder = createServer()
    await new Promise<void>((done) =>
      holder.listen(agentPort, "127.0.0.1", done)
    )
    try {
      const out = await run("serve")
      await until(() => out.exits.length > 0)
      assert.deepEqual(out.exits, [1])
      assert.match(out.stderr, /^mcp-relay: .*EADDRINUSE/)
    } finally {
      holder.close()
    }
  })
})
