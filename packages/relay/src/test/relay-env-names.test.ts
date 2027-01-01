/**
 * Settings are read as MCP_RELAY_*, and a relay set up while it lived in
 * things-mcp-server, with THINGS_RELAY_* settings, keeps working unchanged.
 */

import { afterAll as after, describe, it } from "vitest"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadRelayConfig, relayEnv } from "../relay/config.js"
import { hashPassphrase, sha256, sha256Hex } from "../relay/crypto.js"

const roots: string[] = []
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

async function credentials(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "mcp-relay-env-"))
  roots.push(root)
  const creds = join(root, "credentials")
  mkdirSync(creds, { mode: 0o700 })
  mkdirSync(join(root, "state"), { mode: 0o700 })
  writeFileSync(
    join(creds, "owner-passphrase-hash"),
    `${await hashPassphrase("correct horse battery", { N: 1024, r: 8, p: 1 })}\n`,
    { mode: 0o400 }
  )
  writeFileSync(
    join(creds, "agent-token-hash"),
    `${sha256Hex("agent-token-for-tests-only")}\n`,
    { mode: 0o400 }
  )
  return root
}

describe("relay setting names", () => {
  it("copies a THINGS_RELAY_ setting to its MCP_RELAY_ name", () => {
    const env = relayEnv({ THINGS_RELAY_SCOPE: "things", PATH: "/bin" })
    assert.equal(env.MCP_RELAY_SCOPE, "things")
    assert.equal(env.PATH, "/bin")
  })

  it("accepts both names when they agree, and refuses them when they differ", () => {
    assert.equal(
      relayEnv({ MCP_RELAY_SCOPE: "eido", THINGS_RELAY_SCOPE: "eido" })
        .MCP_RELAY_SCOPE,
      "eido"
    )
    assert.throws(
      () => relayEnv({ MCP_RELAY_SCOPE: "eido", THINGS_RELAY_SCOPE: "things" }),
      /MCP_RELAY_SCOPE and THINGS_RELAY_SCOPE are both set, to different values/
    )
  })

  it("loads the same config from either set of names", async () => {
    const root = await credentials()
    const settings = {
      PUBLIC_URL: "https://macbook.tail1234.ts.net",
      AGENT_LISTEN: "127.0.0.1:8788",
      STATE_DIR: join(root, "state"),
      CREDENTIALS_DIR: join(root, "credentials"),
      SERVICE_NAME: "Things",
      CONSENT_PURPOSE: "read and change your Things to-dos",
      SCOPE: "things",
    }
    const named = (prefix: string): NodeJS.ProcessEnv =>
      Object.fromEntries(
        Object.entries(settings).map(([k, v]) => [prefix + k, v])
      )

    const current = loadRelayConfig(named("MCP_RELAY_"))
    const legacy = loadRelayConfig(named("THINGS_RELAY_"))
    for (const config of [current, legacy]) {
      assert.equal(config.publicUrl.origin, "https://macbook.tail1234.ts.net")
      assert.equal(config.serviceName, "Things")
      assert.equal(config.consentPurpose, "read and change your Things to-dos")
      assert.equal(config.scope, "things")
      assert.deepEqual(
        config.agentTokenHash,
        sha256("agent-token-for-tests-only")
      )
    }
  })

  it("names the MCP_RELAY_ setting when one is missing", () => {
    assert.throws(() => loadRelayConfig({}), /MCP_RELAY_PUBLIC_URL is required/)
  })
})
