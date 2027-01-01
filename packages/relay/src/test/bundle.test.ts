/**
 * build.ts: the one file the container copies. It must be the same bytes from
 * any checkout and whatever else is installed, and run with nothing installed.
 */

import { afterAll, describe, it } from "vitest"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { request } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { buildRelay } from "../../build.ts"
import { sha256Hex } from "../relay/crypto.js"

const PACKAGE = resolve(".")
const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-relay-bundle-"))
  roots.push(dir)
  return dir
}

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** A copy of this package in `dir`, using the same installed libraries. */
function checkout(dir: string): string {
  for (const part of ["src", "build.ts", "package.json"])
    cpSync(join(PACKAGE, part), join(dir, part), { recursive: true })
  symlinkSync(join(PACKAGE, "node_modules"), join(dir, "node_modules"))
  return dir
}

async function built(dir: string): Promise<string> {
  const out = join(temp(), "bundle.mjs")
  await buildRelay(dir, out)
  return readFileSync(out, "utf8")
}

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => done(port))
    })
  })

describe("the relay bundle", () => {
  it("is byte for byte the same from checkouts in different places", async () => {
    const near = await built(checkout(temp()))
    const far = await built(
      checkout(join(temp(), "a", "much", "deeper", "checkout"))
    )
    assert.ok(
      near === far,
      "the two builds differ: something of the checkout's path is in the bundle"
    )
  })

  it("takes in nothing a library does not declare, whatever else is installed", async () => {
    const dir = temp()
    write(
      dir,
      "package.json",
      JSON.stringify({ name: "app", dependencies: { lib: "1.0.0" } })
    )
    write(
      dir,
      "src/relay/cli.ts",
      'import lib from "lib";\nconsole.log(lib);\n'
    )
    write(
      dir,
      "node_modules/lib/package.json",
      JSON.stringify({ name: "lib", main: "index.js" })
    )
    write(
      dir,
      "node_modules/lib/index.js",
      'try { require("extra"); } catch {}\nmodule.exports = "lib";\n'
    )
    const before = await built(dir)
    write(
      dir,
      "node_modules/extra/index.js",
      'module.exports = "installed for another package";\n'
    )
    assert.equal(await built(dir), before)
  })

  it("runs alone, with nothing installed beside it", async () => {
    const dir = temp()
    const bundle = join(dir, "mcp-relay.mjs")
    await buildRelay(PACKAGE, bundle)
    const hashed = spawnSync(process.execPath, [bundle, "hash-passphrase"], {
      cwd: dir,
      encoding: "utf8",
      input: "correct horse battery\n",
    })
    assert.match(hashed.stdout, /^scrypt\$32768\$8\$1\$/, hashed.stderr)

    mkdirSync(join(dir, "credentials"), { mode: 0o700 })
    writeFileSync(
      join(dir, "credentials", "owner-passphrase-hash"),
      hashed.stdout,
      { mode: 0o400 }
    )
    writeFileSync(
      join(dir, "credentials", "agent-token-hash"),
      `${sha256Hex("agent-token-for-tests-only")}\n`,
      { mode: 0o400 }
    )
    const [publicPort, agentPort] = [await freePort(), await freePort()]
    const relay = spawn(process.execPath, [bundle, "serve"], {
      cwd: dir,
      env: {
        MCP_RELAY_PUBLIC_URL: "https://mac.example.ts.net",
        MCP_RELAY_LISTEN: `127.0.0.1:${publicPort}`,
        MCP_RELAY_AGENT_LISTEN: `127.0.0.1:${agentPort}`,
        MCP_RELAY_STATE_DIR: join(dir, "state"),
        MCP_RELAY_CREDENTIALS_DIR: join(dir, "credentials"),
      },
    })
    try {
      let said = ""
      await new Promise<void>((up, failed) => {
        relay.stderr.on("data", (chunk) => {
          said += String(chunk)
          if (said.includes("agent on")) up()
        })
        relay.on("exit", () => failed(new Error(said)))
      })
      // express, the SDK's router and zod all answer from the one file.
      assert.equal(
        (await fetch(`http://127.0.0.1:${agentPort}/agent/poll?wait=0`)).status,
        401
      )
      // fetch() rewrites Host, so a raw request stands in for the proxy.
      const registered = await new Promise<number>((done, failed) => {
        const headers = {
          host: "mac.example.ts.net",
          "content-type": "application/json",
        }
        const req = request(
          {
            host: "127.0.0.1",
            port: publicPort,
            method: "POST",
            path: "/register",
            headers,
          },
          (res) => {
            res.resume()
            done(res.statusCode ?? 0)
          }
        )
        req.on("error", failed)
        req.end(
          JSON.stringify({ redirect_uris: ["https://evil.example/callback"] })
        )
      })
      assert.equal(registered, 400)
    } finally {
      relay.kill()
    }
  })
})
