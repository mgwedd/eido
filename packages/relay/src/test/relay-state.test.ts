/**
 * The relay's state file when things go wrong (DECISIONS.md D-024): a disk
 * that fills in the middle of a save, a file that is damaged when the relay
 * starts, and what a client gets when a change cannot be saved.
 */

import { build } from "esbuild"
import { afterEach, describe, it } from "vitest"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js"
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"

import { hashPassphrase } from "../relay/crypto.js"
import { RelayOAuthProvider } from "../relay/oauth.js"
import {
  DAMAGED_KEPT,
  emptyState,
  FileStateStore,
  MemoryStateStore,
  type RelayStateData,
} from "../relay/store.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const PASSPHRASE = "correct horse battery"
const RESOURCE = new URL("https://mac.example.ts.net/mcp")

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-state-"))
  dirs.push(dir)
  return dir
}

/** A state with one signed-in client. */
function signedIn(): RelayStateData {
  return {
    ...emptyState(),
    clients: {
      claude: {
        client_id: "claude",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      },
    },
    refreshTokens: {
      aa: {
        clientId: "claude",
        familyId: "f",
        scopes: ["mcp"],
        resource: RESOURCE.href,
        expiresAt: 2e9,
      },
    },
    usedRefreshTokens: {
      bb: { familyId: "f", expiresAt: 2e9, rotatedAt: 1, successors: ["aa"] },
    },
    clientLastUsed: { claude: 1 },
  }
}

describe("relay state file, saving", () => {
  it("keeps the good file when the disk fills in the middle of a save", async () => {
    const dir = scratch()
    new FileStateStore(dir).save(signedIn())
    const file = join(dir, "relay-state.json")
    const good = readFileSync(file, "utf8")
    // A limit on file size stands in for the full disk: the write that crosses
    // it is cut short, and only the next one fails.
    const script = `
      import { emptyState, FileStateStore } from ${JSON.stringify(resolve("src/relay/store.ts"))};
      const big = { ...emptyState(), clientLastUsed: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["client-" + i, i])) };
      try { new FileStateStore(${JSON.stringify(dir)}).save(big); console.log("saved"); } catch (err) { console.log(err.code); }`
    // Built first, so plain Node can run it: the limit is on the process.
    const built = join(scratch(), "save.mjs")
    await build({
      stdin: { contents: script, resolveDir: resolve("."), loader: "ts" },
      outfile: built,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "warning",
    })
    const child = spawnSync(
      "bash",
      ["-c", 'ulimit -f 16; exec "$@"', "sh", process.execPath, built],
      { encoding: "utf8" }
    )
    assert.equal(child.stdout.trim(), "EFBIG", child.stderr)
    assert.equal(readFileSync(file, "utf8"), good)
    assert.deepEqual(
      readdirSync(dir),
      ["relay-state.json"],
      "the part written is not left behind"
    )
  })
})

describe("relay state file, starting on a damaged one", () => {
  const file = (dir: string) => join(dir, "relay-state.json")
  const setAside = (dir: string) =>
    readdirSync(dir)
      .filter((f) => f.includes("damaged"))
      .sort()
  const load = (dir: string, now = Date.UTC(2026, 0, 2)) => {
    const lines: string[] = []
    const state = new FileStateStore(dir, {
      now: () => now,
      log: (l) => lines.push(l),
    }).load()
    return { state, log: lines.join("\n") }
  }

  it("starts empty, keeps the file whole, and says what to do until a client has signed in", () => {
    const dir = scratch()
    const cut = JSON.stringify(signedIn()).slice(0, 200)
    writeFileSync(file(dir), cut, { mode: 0o600 })

    const first = load(dir)
    assert.deepEqual(first.state, emptyState())
    const kept = "relay-state.damaged-2026-01-02T00-00-00-000Z.json"
    assert.deepEqual(readdirSync(dir), [kept])
    assert.equal(readFileSync(join(dir, kept), "utf8"), cut)
    assert.equal(statSync(join(dir, kept)).mode & 0o777, 0o600)
    assert.match(
      first.log,
      /sign-ins lost: .*kept as relay-state\.damaged-2026-01-02T00-00-00-000Z\.json\. Connect Claude/
    )

    // A client that registered but never signed in changes nothing.
    new FileStateStore(dir).save({
      ...emptyState(),
      clients: signedIn().clients,
    })
    assert.match(load(dir).log, /sign-ins lost: /)
    new FileStateStore(dir).save(signedIn())
    const later = load(dir)
    assert.deepEqual(later.state, signedIn())
    assert.equal(later.log, "")
  })

  it("takes nothing from a file that parses but has the wrong shape", () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- left out of the copy
    const { usedRefreshTokens: _, ...noReuseRecords } = signedIn()
    const wrong: unknown[] = [
      null,
      [],
      {},
      { ...signedIn(), version: "1" },
      { ...signedIn(), version: 0 },
      noReuseRecords,
      { ...signedIn(), refreshTokens: { aa: { clientId: "claude" } } },
      { ...signedIn(), clients: { claude: { client_id: "claude" } } },
    ]
    for (const value of wrong) {
      const dir = scratch()
      writeFileSync(file(dir), JSON.stringify(value), { mode: 0o600 })
      assert.deepEqual(load(dir).state, emptyState(), JSON.stringify(value))
      assert.equal(setAside(dir).length, 1, JSON.stringify(value))
    }
  })

  it("reads a file from before clients' last use was kept", () => {
    const dir = scratch()
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- left out of the copy
    const { clientLastUsed: _, ...older } = signedIn()
    writeFileSync(file(dir), JSON.stringify(older), { mode: 0o600 })
    assert.deepEqual(load(dir).state, { ...signedIn(), clientLastUsed: {} })
    assert.deepEqual(setAside(dir), [])
  })

  it("refuses a newer relay's file and leaves it alone", () => {
    const dir = scratch()
    const newer = JSON.stringify({ version: 2, grants: [] })
    writeFileSync(file(dir), newer, { mode: 0o600 })
    assert.throws(
      () => load(dir),
      /unsupported relay state version .*a newer relay wrote it/
    )
    assert.deepEqual(readdirSync(dir), ["relay-state.json"])
    assert.equal(readFileSync(file(dir), "utf8"), newer)
  })

  it("writes over no earlier damaged file, and keeps only the newest few", () => {
    const dir = scratch()
    const at = Date.UTC(2026, 0, 2)
    for (let i = 0; i <= DAMAGED_KEPT; i++) {
      writeFileSync(file(dir), `damaged ${i}`, { mode: 0o600 })
      // The clock stands still, as after a restart that set it back.
      load(dir, at)
    }
    const texts = setAside(dir).map((f) => readFileSync(join(dir, f), "utf8"))
    assert.deepEqual(
      texts,
      Array.from({ length: DAMAGED_KEPT }, (_, i) => `damaged ${i + 1}`)
    )
  })
})

/** A store whose disk can be full. */
class FullableStore extends MemoryStateStore {
  full = false
  override save(state: RelayStateData): void {
    if (this.full) throw new Error("ENOSPC: no space left on device, write")
    super.save(state)
  }
}

describe("when a change cannot be saved", () => {
  async function start(store = new FullableStore(), maxClients = 5) {
    const lines: string[] = []
    const make = async () =>
      new RelayOAuthProvider({
        publicUrl: new URL(RESOURCE.origin),
        resourceUrl: RESOURCE,
        redirectUris: [CALLBACK],
        ownerPassphraseHash: await hashPassphrase(PASSPHRASE, {
          N: 1024,
          r: 8,
          p: 1,
        }),
        accessTokenTtlSec: 3600,
        refreshTokenTtlSec: 86400,
        maxClients,
        store,
        log: (l) => lines.push(l),
      })
    return { store, provider: await make(), restart: make, lines }
  }

  function register(
    provider: RelayOAuthProvider,
    id: string
  ): OAuthClientInformationFull {
    const client = provider.clientsStore.registerClient?.({
      client_id: id,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as OAuthClientInformationFull)
    assert.ok(client && !(client instanceof Promise))
    return client
  }

  async function code(
    provider: RelayOAuthProvider,
    client: OAuthClientInformationFull
  ): Promise<string> {
    let html = ""
    const res = {
      setHeader: () => res,
      status: () => res,
      type: () => res,
      send: (b: string) => ((html = b), res),
    }
    await provider.authorize(
      client,
      { codeChallenge: "c", redirectUri: CALLBACK, resource: RESOURCE },
      res as never
    )
    const outcome = await provider.completeConsent(
      /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? "",
      PASSPHRASE,
      true
    )
    assert.equal(outcome.kind, "redirect")
    return (
      new URL(
        outcome.kind === "redirect" ? outcome.location : ""
      ).searchParams.get("code") ?? ""
    )
  }

  async function signIn(provider: RelayOAuthProvider, id: string) {
    const client = register(provider, id)
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      await code(provider, client)
    )
    return {
      client,
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? "",
    }
  }

  it("a refresh gets a server error, and the same token works once there is room, even after a restart", async () => {
    const { store, provider, restart, lines } = await start()
    const { client, access, refresh } = await signIn(provider, "claude")
    const saved = store.load()
    store.full = true
    await assert.rejects(
      provider.exchangeRefreshToken(client, refresh),
      ServerError
    )
    await provider.verifyAccessToken(access)
    assert.deepEqual(store.load(), saved)
    assert.match(
      lines.join("\n"),
      /state not saved, so the last change was undone: ENOSPC/
    )
    store.full = false
    // From the file, as after a restart; then, with that undone, from memory.
    assert.ok(
      (await (await restart()).exchangeRefreshToken(client, refresh))
        .refresh_token
    )
    store.save(saved)
    assert.ok(
      (await provider.exchangeRefreshToken(client, refresh)).refresh_token
    )
    // Neither was a repeat: the token had not been used up.
    assert.doesNotMatch(lines.join("\n"), /repeat within the grace window/)
  })

  it("a sign-in gets no tokens, and its code cannot be used again", async () => {
    const { store, provider, lines } = await start()
    const client = register(provider, "claude")
    const once = await code(provider, client)
    store.full = true
    await assert.rejects(
      provider.exchangeAuthorizationCode(client, once),
      ServerError
    )
    store.full = false
    await assert.rejects(
      provider.exchangeAuthorizationCode(client, once),
      /invalid or expired authorization code/
    )
    assert.deepEqual(store.load().refreshTokens, {})
    assert.doesNotMatch(lines.join("\n"), /client signed in/)
  })

  it("a registration is undone whole, with the client it would have evicted", async () => {
    const { store, provider } = await start(new FullableStore(), 1)
    const old = await signIn(provider, "old")
    store.full = true
    assert.throws(() => register(provider, "new"), ServerError)
    assert.equal(await provider.clientsStore.getClient("new"), undefined)
    await provider.verifyAccessToken(old.access)
    store.full = false
    assert.ok(
      (await provider.exchangeRefreshToken(old.client, old.refresh))
        .refresh_token
    )
  })

  it("a revocation holds at once, and asking again saves it", async () => {
    const { store, provider, restart } = await start()
    const { client, access, refresh } = await signIn(provider, "claude")
    store.full = true
    await assert.rejects(
      provider.revokeToken(client, { token: refresh }),
      ServerError
    )
    await assert.rejects(provider.verifyAccessToken(access))
    await assert.rejects(
      provider.exchangeRefreshToken(client, refresh),
      /already used/
    )
    // Still not saved, so a repeat must not be told that all is well.
    await assert.rejects(
      provider.revokeToken(client, { token: refresh }),
      ServerError
    )
    store.full = false
    await provider.revokeToken(client, { token: refresh })
    await assert.rejects(
      (await restart()).exchangeRefreshToken(client, refresh),
      /already used/
    )
  })

  it("a reused token ends its grant at once, and the next save of anything records it", async () => {
    const { store, provider, restart } = await start()
    const { client, refresh } = await signIn(provider, "claude")
    const second =
      (await provider.exchangeRefreshToken(client, refresh)).refresh_token ?? ""
    const third =
      (await provider.exchangeRefreshToken(client, second)).refresh_token ?? ""
    store.full = true
    await assert.rejects(
      provider.exchangeRefreshToken(client, refresh),
      /already used/
    )
    await assert.rejects(
      provider.exchangeRefreshToken(client, third),
      /already used/
    )
    store.full = false
    register(provider, "another")
    await assert.rejects(
      (await restart()).exchangeRefreshToken(client, third),
      /already used/
    )
  })
})
