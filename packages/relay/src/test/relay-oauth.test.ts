import { describe, it } from "vitest"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js"

import { hashPassphrase, verifyPassphrase } from "../relay/crypto.js"
import {
  LOCKOUT_FAILURES,
  RelayOAuthProvider,
  UNANSWERED_REFRESH_SEC,
} from "../relay/oauth.js"
import { FileStateStore, MemoryStateStore, emptyState } from "../relay/store.js"

const CHEAP = { N: 1024, r: 8, p: 1 }
const PUBLIC = new URL("https://things.example.com")
const RESOURCE = new URL("https://things.example.com/mcp")
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

/** A stand-in for express's Response that records what authorize() sends. */
function fakeRes() {
  const out = { status: 0, body: "", headers: new Map<string, string>() }
  const res = {
    setHeader(k: string, v: string) {
      out.headers.set(k.toLowerCase(), v)
      return res
    },
    status(n: number) {
      out.status = n
      return res
    },
    type() {
      return res
    },
    send(b: string) {
      out.body = b
      return res
    },
  }
  return { res, out }
}

async function setup(
  opts: {
    now?: () => number
    store?: MemoryStateStore
    log?: (line: string) => void
  } = {}
) {
  const store = opts.store ?? new MemoryStateStore()
  const provider = new RelayOAuthProvider({
    publicUrl: PUBLIC,
    resourceUrl: RESOURCE,
    redirectUris: [CALLBACK],
    ownerPassphraseHash: await hashPassphrase("correct horse battery", CHEAP),
    accessTokenTtlSec: 3600,
    refreshTokenTtlSec: 30 * 86400,
    maxClients: 3,
    store,
    ...(opts.now ? { now: opts.now } : {}),
    log: opts.log ?? (() => {}),
  })
  return { provider, store }
}

let clientCounter = 0
async function register(
  provider: RelayOAuthProvider,
  redirect = CALLBACK
): Promise<OAuthClientInformationFull> {
  const register = provider.clientsStore.registerClient?.bind(
    provider.clientsStore
  )
  assert.ok(register)
  return register({
    client_id: `client-${++clientCounter}`,
    client_id_issued_at: clientCounter,
    client_name: "Claude",
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
  } as unknown as OAuthClientInformationFull)
}

const HOUR = 3_600_000
const VERIFIER = "v".repeat(64)
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url")

async function getCode(
  provider: RelayOAuthProvider,
  client: OAuthClientInformationFull
): Promise<string> {
  const { res, out } = fakeRes()
  await provider.authorize(
    client,
    {
      codeChallenge: CHALLENGE,
      redirectUri: CALLBACK,
      state: "st",
      resource: RESOURCE,
    },
    res as never
  )
  assert.equal(out.status, 200)
  assert.match(
    out.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/
  )
  const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1]
  assert.ok(pending)
  const outcome = await provider.completeConsent(
    pending,
    "correct horse battery",
    true
  )
  assert.equal(outcome.kind, "redirect")
  const location = new URL(outcome.kind === "redirect" ? outcome.location : "")
  assert.equal(location.searchParams.get("state"), "st")
  const code = location.searchParams.get("code")
  assert.ok(code)
  return code
}

describe("relay crypto", () => {
  it("hashes and verifies a passphrase", async () => {
    const h = await hashPassphrase("a long passphrase", CHEAP)
    assert.match(h, /^scrypt\$1024\$8\$1\$/)
    assert.equal(await verifyPassphrase("a long passphrase", h), true)
    assert.equal(await verifyPassphrase("a long passphrasE", h), false)
  })
})

describe("relay OAuth provider", () => {
  it("refuses to register a redirect URI that is not on the allowlist", async () => {
    const { provider } = await setup()
    await assert.rejects(
      register(provider, "https://evil.example/callback"),
      /allowlist/
    )
  })

  it("runs the code flow and issues a token bound to the /mcp resource", async () => {
    const { provider } = await setup()
    const client = await register(provider)
    const code = await getCode(provider, client)
    assert.equal(
      await provider.challengeForAuthorizationCode(client, code),
      CHALLENGE
    )
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      CALLBACK,
      RESOURCE
    )
    assert.equal(tokens.token_type, "Bearer")
    assert.ok(tokens.access_token.startsWith("tra_"))
    const info = await provider.verifyAccessToken(tokens.access_token)
    assert.equal(info.clientId, client.client_id)
    assert.deepEqual(info.scopes, ["mcp"])
    assert.equal(info.resource?.href, RESOURCE.href)
  })

  it("rejects a resource other than this relay's MCP endpoint", async () => {
    const { provider } = await setup()
    const client = await register(provider)
    const { res } = fakeRes()
    await assert.rejects(
      provider.authorize(
        client,
        {
          codeChallenge: CHALLENGE,
          redirectUri: CALLBACK,
          resource: new URL("https://other.example/mcp"),
        },
        res as never
      ),
      /resource/
    )
  })

  it("treats a reused code as theft and revokes what it issued", async () => {
    const { provider } = await setup()
    const client = await register(provider)
    const code = await getCode(provider, client)
    const tokens = await provider.exchangeAuthorizationCode(client, code)
    await assert.rejects(
      provider.challengeForAuthorizationCode(client, code),
      /already used/
    )
    await assert.rejects(
      provider.verifyAccessToken(tokens.access_token),
      /invalid or expired/
    )
    assert.ok(tokens.refresh_token)
    await assert.rejects(
      provider.exchangeRefreshToken(client, tokens.refresh_token),
      /already used|invalid/
    )
  })

  /** A provider on a clock the test moves, and a client holding one refresh token. */
  async function signedIn(opts: { log?: (line: string) => void } = {}) {
    const clock = { now: 1_000_000_000_000 }
    const store = new MemoryStateStore()
    const { provider } = await setup({ now: () => clock.now, store, ...opts })
    const client = await register(provider)
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      await getCode(provider, client)
    )
    const refresh = async (token: string | undefined) => {
      assert.ok(token)
      const next = await provider.exchangeRefreshToken(client, token)
      assert.ok(next.refresh_token)
      return { access: next.access_token, refresh: next.refresh_token }
    }
    assert.ok(tokens.refresh_token)
    return {
      clock,
      store,
      provider,
      client,
      first: tokens.refresh_token,
      refresh,
    }
  }

  it("gives both of two concurrent refreshes a working pair", async () => {
    const { provider, first, refresh } = await signedIn()
    const [a, b] = await Promise.all([refresh(first), refresh(first)])
    assert.notEqual(a.refresh, b.refresh)
    await provider.verifyAccessToken(a.access)
    await provider.verifyAccessToken(b.access)
    // The client keeps whichever answer it read last; either one carries on.
    const next = await refresh(a.refresh)
    await provider.verifyAccessToken(next.access)
  })

  it("answers a retried refresh within the grace window, also after a restart", async () => {
    const { clock, store, client, first, refresh } = await signedIn()
    await refresh(first) // the response is lost
    clock.now += 60_000
    const { provider: restarted } = await setup({ now: () => clock.now, store })
    const retry = await restarted.exchangeRefreshToken(client, first)
    await restarted.verifyAccessToken(retry.access_token)
  })

  it("answers a refresh whose answer was lost while the Mac slept, also after a restart", async () => {
    const { clock, store, client, first, refresh } = await signedIn()
    await refresh(first) // the Mac sleeps before the answer is out
    clock.now += 64 * HOUR
    const { provider: woken } = await setup({ now: () => clock.now, store })
    const retry = await woken.exchangeRefreshToken(client, first)
    await woken.verifyAccessToken(retry.access_token)
    assert.ok(retry.refresh_token)
    const next = await woken.exchangeRefreshToken(client, retry.refresh_token)
    await woken.verifyAccessToken(next.access_token)
  })

  it("ends that at the cap, which a repeat does not extend", async () => {
    const { clock, first, refresh } = await signedIn()
    await refresh(first)
    clock.now += UNANSWERED_REFRESH_SEC * 1000
    await refresh(first)
    clock.now += 61_000
    await assert.rejects(refresh(first), /already used/)
  })

  it("replaces the pair that was never used, so presenting it is reuse", async () => {
    const { clock, provider, first, refresh } = await signedIn()
    const lost = await refresh(first)
    clock.now += 61_000
    const late = await refresh(first)
    await assert.rejects(
      provider.verifyAccessToken(lost.access),
      /invalid or expired/
    )
    await assert.rejects(refresh(lost.refresh), /already used/)
    await assert.rejects(
      provider.verifyAccessToken(late.access),
      /invalid or expired/
    )
    await assert.rejects(refresh(late.refresh), /already used/)
  })

  it("gives two late refreshes at once a working pair each", async () => {
    const { clock, provider, first, refresh } = await signedIn()
    await refresh(first)
    clock.now += 8 * HOUR
    const [a, b] = await Promise.all([refresh(first), refresh(first)])
    await provider.verifyAccessToken(a.access)
    await provider.verifyAccessToken(b.access)
  })

  it("remembers across a restart that the answer arrived", async () => {
    const { clock, store, provider, client, first, refresh } = await signedIn()
    const second = await refresh(first)
    await provider.verifyAccessToken(second.access)
    clock.now += 61_000
    const { provider: restarted } = await setup({ now: () => clock.now, store })
    await assert.rejects(
      restarted.exchangeRefreshToken(client, first),
      /already used/
    )
    await assert.rejects(
      restarted.exchangeRefreshToken(client, second.refresh),
      /already used/
    )
  })

  it("gives a token rotated by an older relay only the grace window", async () => {
    const { clock, store, client, first, refresh } = await signedIn()
    await refresh(first)
    // That relay did not note whether the answer was used.
    const state = store.load()
    for (const used of Object.values(state.usedRefreshTokens))
      delete used.unansweredUntil
    store.save(state)
    clock.now += 61_000
    const { provider: updated } = await setup({ now: () => clock.now, store })
    await assert.rejects(
      updated.exchangeRefreshToken(client, first),
      /already used/
    )
  })

  it("lets a client that lost the answer revoke with the token it has, and no other client", async () => {
    const { clock, provider, client, first, refresh } = await signedIn()
    const lost = await refresh(first)
    clock.now += 8 * HOUR
    const other = await register(provider)
    await provider.revokeToken(other, { token: first })
    const retry = await refresh(first)
    clock.now += 61_000
    await provider.revokeToken(client, { token: first })
    await assert.rejects(
      provider.verifyAccessToken(retry.access),
      /invalid or expired/
    )
    await assert.rejects(refresh(first), /already used/)
    await assert.rejects(refresh(lost.refresh), /already used/)
  })

  it("revokes the grant when a rotated token is reused after the grace window and its answer had arrived", async () => {
    const { clock, provider, first, refresh } = await signedIn()
    const second = await refresh(first)
    await provider.verifyAccessToken(second.access)
    clock.now += 61_000
    await assert.rejects(refresh(first), /already used/)
    await assert.rejects(
      provider.verifyAccessToken(second.access),
      /invalid or expired/
    )
    await assert.rejects(refresh(second.refresh), /already used/)
  })

  it("revokes the grant at once when the successor has been used", async () => {
    const { provider, first, refresh } = await signedIn()
    const second = await refresh(first)
    const third = await refresh(second.refresh)
    await assert.rejects(refresh(first), /already used/)
    await assert.rejects(
      provider.verifyAccessToken(third.access),
      /invalid or expired/
    )
    await assert.rejects(refresh(third.refresh), /already used/)
  })

  it("retires the other pair once one is used, so presenting it is reuse", async () => {
    const { provider, first, refresh } = await signedIn()
    const thief = await refresh(first)
    const owner = await refresh(first)
    const ownerNext = await refresh(owner.refresh)
    await assert.rejects(refresh(thief.refresh), /already used/)
    await assert.rejects(
      provider.verifyAccessToken(ownerNext.access),
      /invalid or expired/
    )
  })

  it("logs refreshes, revocations, registrations and evictions without any token", async () => {
    const lines: string[] = []
    const { provider, client, first, refresh } = await signedIn({
      log: (l) => lines.push(l),
    })
    const second = await refresh(first)
    const third = await refresh(second.refresh)
    await assert.rejects(refresh(first), /already used/)
    await register(provider)
    await register(provider)
    await register(provider) // the list holds three
    const iso = String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z `
    for (const event of [
      `client registered ${client.client_id}`,
      `refresh ok for client ${client.client_id}`,
      `grant revoked for client ${client.client_id}: refresh token reused`,
      `refresh failed for client ${client.client_id}: refresh token was already used`,
      "client evicted ",
    ]) {
      assert.ok(
        lines.some((l) => new RegExp(iso).test(l) && l.includes(event)),
        `${event}\n${lines.join("\n")}`
      )
    }
    const secrets = [
      first,
      second.refresh,
      second.access,
      third.refresh,
      third.access,
    ]
    for (const l of lines) {
      assert.ok(!l.includes("\n"), l)
      for (const t of secrets)
        assert.ok(
          !l.includes(t) &&
            !l.includes(createHash("sha256").update(t).digest("hex")),
          l
        )
    }
  })

  it("refuses a refresh token presented by another client", async () => {
    const { provider } = await setup()
    const a = await register(provider)
    const b = await register(provider)
    const tokens = await provider.exchangeAuthorizationCode(
      a,
      await getCode(provider, a)
    )
    assert.ok(tokens.refresh_token)
    await assert.rejects(
      provider.exchangeRefreshToken(b, tokens.refresh_token),
      /another client/
    )
  })

  it("expires access tokens", async () => {
    let now = 1_000_000_000_000
    const { provider } = await setup({ now: () => now })
    const client = await register(provider)
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      await getCode(provider, client)
    )
    now += 3601 * 1000
    await assert.rejects(
      provider.verifyAccessToken(tokens.access_token),
      /invalid or expired/
    )
  })

  it("locks the consent form after repeated wrong passphrases", async () => {
    const { provider } = await setup()
    const client = await register(provider)
    const { res, out } = fakeRes()
    await provider.authorize(
      client,
      { codeChallenge: CHALLENGE, redirectUri: CALLBACK },
      res as never
    )
    const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1]
    assert.ok(pending)
    for (let i = 0; i < LOCKOUT_FAILURES; i++) {
      const o = await provider.completeConsent(pending, "wrong", true)
      assert.equal(o.kind === "page" ? o.status : 0, 401)
    }
    assert.equal(provider.isLockedOut(), true)
    const locked = await provider.completeConsent(
      pending,
      "correct horse battery",
      true
    )
    assert.equal(locked.kind === "page" ? locked.status : 0, 429)
  })

  it("redirects with access_denied when the owner denies", async () => {
    const { provider } = await setup()
    const client = await register(provider)
    const { res, out } = fakeRes()
    await provider.authorize(
      client,
      { codeChallenge: CHALLENGE, redirectUri: CALLBACK, state: "s1" },
      res as never
    )
    const pending = /name="pending" value="([^"]+)"/.exec(out.body)?.[1]
    assert.ok(pending)
    const o = await provider.completeConsent(pending, "", false)
    assert.equal(o.kind, "redirect")
    const loc = new URL(o.kind === "redirect" ? o.location : "")
    assert.equal(loc.searchParams.get("error"), "access_denied")
    assert.equal(loc.searchParams.get("state"), "s1")
  })

  it("escapes a hostile client name on the consent page", async () => {
    const { provider } = await setup()
    const register = provider.clientsStore.registerClient?.bind(
      provider.clientsStore
    )
    assert.ok(register)
    const client = await register({
      client_id: "hostile",
      client_name: "<script>alert(1)</script>",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    } as unknown as OAuthClientInformationFull)
    const { res, out } = fakeRes()
    await provider.authorize(
      client,
      { codeChallenge: CHALLENGE, redirectUri: CALLBACK },
      res as never
    )
    assert.ok(!out.body.includes("<script>"))
    assert.ok(out.body.includes("&lt;script&gt;"))
  })

  it("keeps clients and refresh tokens across a restart, but not access tokens", async () => {
    const store = new MemoryStateStore()
    const { provider } = await setup({ store })
    const client = await register(provider)
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      await getCode(provider, client)
    )
    assert.ok(tokens.refresh_token)

    const { provider: restarted } = await setup({ store })
    await assert.rejects(
      restarted.verifyAccessToken(tokens.access_token),
      /invalid or expired/
    )
    const fresh = await restarted.exchangeRefreshToken(
      client,
      tokens.refresh_token
    )
    await restarted.verifyAccessToken(fresh.access_token)
  })

  it("evicts the least recently used client without a grant, not the oldest", async () => {
    let now = 1_000_000_000_000
    const { provider } = await setup({ now: () => now })
    const tick = () => (now += 1000)
    const a = await register(provider)
    tick()
    const b = await register(provider)
    tick()
    const c = await register(provider)
    tick()
    // a is the oldest but was just used; c holds a grant.
    await getCode(provider, a)
    await provider.exchangeAuthorizationCode(c, await getCode(provider, c))
    tick()
    await register(provider)
    assert.equal(await provider.clientsStore.getClient(b.client_id), undefined)
    assert.ok(await provider.clientsStore.getClient(a.client_id))
    assert.ok(await provider.clientsStore.getClient(c.client_id))
  })

  it("evicts the least recently used grant when every client has one, instead of refusing", async () => {
    let now = 1_000_000_000_000
    const lines: string[] = []
    const { provider } = await setup({
      now: () => now,
      log: (l) => lines.push(l),
    })
    const clients = []
    for (let i = 0; i < 3; i++) {
      const client = await register(provider)
      const tokens = await provider.exchangeAuthorizationCode(
        client,
        await getCode(provider, client)
      )
      clients.push({ client, tokens })
      now += 1000
    }
    const [a, b, c] = clients
    assert.ok(a && b && c)
    // Using a's access token makes b the least recently used.
    await provider.verifyAccessToken(a.tokens.access_token)
    const fourth = await register(provider)
    assert.ok(await provider.clientsStore.getClient(fourth.client_id))
    assert.equal(
      await provider.clientsStore.getClient(b.client.client_id),
      undefined
    )
    await assert.rejects(
      provider.verifyAccessToken(b.tokens.access_token),
      /invalid or expired/
    )
    await assert.rejects(
      provider.exchangeRefreshToken(b.client, b.tokens.refresh_token ?? ""),
      /already used/
    )
    await provider.verifyAccessToken(c.tokens.access_token)
    assert.ok(
      lines.some(
        (l) =>
          l.includes(`client evicted ${b.client.client_id}`) &&
          l.includes("every client had a live grant")
      ),
      lines.join("\n")
    )
  })
})

describe("relay state file", () => {
  it("syncs the directory after the rename, so a rotation survives a crash", () => {
    const dir = mkdtempSync(join(tmpdir(), "mmr-state-"))
    const events: string[] = []
    const { fsyncSync, renameSync } = fs
    fs.fsyncSync = (fd) => {
      events.push(
        fs.fstatSync(fd).isDirectory() ? "sync directory" : "sync file"
      )
      fsyncSync(fd)
    }
    fs.renameSync = (from, to) => {
      events.push("rename")
      renameSync(from, to)
    }
    syncBuiltinESMExports()
    try {
      new FileStateStore(dir).save(emptyState())
      assert.deepEqual(events, ["sync file", "rename", "sync directory"])
      assert.equal(
        (
          JSON.parse(readFileSync(join(dir, "relay-state.json"), "utf8")) as {
            version: number
          }
        ).version,
        1
      )
    } finally {
      fs.fsyncSync = fsyncSync
      fs.renameSync = renameSync
      syncBuiltinESMExports()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
