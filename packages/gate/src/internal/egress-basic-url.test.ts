import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { egressProbe, neverConnected, startEgressProxy } from "./egress"
import { openControlDb } from "./control-db"
import { getConnectorState } from "./connectors"
import { getConnectorHealth } from "./connector-health"
import { localDay, nextLocalMidnight } from "./connector-quota"
import { signedPin } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

// The proxy's `auth: basic-url` path (SimpleFIN, #51) against a stub Bridge: the access URL from
// the vault becomes a Basic header, a daily request budget is enforced locally, and a refused
// credential disables the connector once. The access URL below is invented.

beforeAll(() => {
  // Local-day arithmetic is checked against hand-written literals for this zone.
  vi.stubEnv("TZ", "America/New_York")
})
afterAll(() => {
  vi.unstubAllEnvs()
})

const HOST = "beta-bridge.simplefin.org"
/** A password whose percent-escape does not decode. */
const MALFORMED_ESCAPE = "%E0%A4%A"
const PASSWORD = "synthetic-pass-9f3"
// Built from parts, so no source line holds a credential-shaped URL.
const USERINFO = ["synthetic-user", PASSWORD].join(":")
const ACCESS_URL = `https://${USERINFO}@beta-bridge.simplefin.org/simplefin`
const BASIC = `Basic ${Buffer.from(USERINFO).toString("base64")}`
const ACCOUNTS = `https://${HOST}/simplefin/accounts?start-date=1700000000`
const ACCESS_KEY = {
  connector: "simplefin",
  kind: "api_key",
  client: "read",
} as const
// 2026-03-10 15:00 in New York (UTC-4 after the DST change on 2026-03-08).
const NOON_ISH = Date.parse("2026-03-10T19:00:00.000Z")

function manifest(requestsPerDay = 3, version = 1): ConnectorManifest {
  return {
    name: "simplefin",
    version,
    description: "Synthetic bank reads",
    auth: { type: "basic-url", scopes: [] },
    egress: {
      hosts: [{ host: HOST, methods: ["GET"], pathPrefixes: ["/simplefin"] }],
    },
    operations: [
      {
        name: "listAccounts",
        effect: "read",
        reversibility: "reversible",
        sensitivity: "high",
        untrustedOutput: true,
        authScopes: [],
        defaultTier: "auto",
        routes: [
          { host: HOST, method: "GET", pathPattern: "/simplefin/accounts" },
        ],
      },
    ],
    triggers: [],
    ledgerMapping: { source: "simplefin", refField: "id" },
    health: {
      backoff: { baseMs: 1, maxMs: 2, jitter: false },
      breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 10 },
      rateLimit: { requestsPerDay },
    },
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function setup(
  options: {
    requestsPerDay?: number
    accessUrl?: string | undefined
    respond?: () => Response | Promise<Response>
    now?: () => number
    reviewed?: ConnectorManifest
  } = {}
) {
  const db = openControlDb(":memory:")
  signedPin(db, manifest(options.requestsPerDay))
  const vault = new InMemoryVault()
  const accessUrl = "accessUrl" in options ? options.accessUrl : ACCESS_URL
  if (accessUrl !== undefined) await vault.set(ACCESS_KEY, accessUrl)
  const upstream = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      options.respond?.() ??
        new Response('{"errors":[],"accounts":[]}', {
          headers: { "content-type": "application/json" },
        })
    )
  )
  let clock = NOON_ISH
  const now = options.now ?? (() => clock)
  const { reviewed } = options
  const proxy = await startEgressProxy({
    db,
    vault,
    fetch: upstream,
    now,
    ...(reviewed === undefined ? {} : { reviewedManifest: () => reviewed }),
  })
  cleanups.push(async () => {
    await proxy.close()
    db.close()
  })
  const request = (target = ACCOUNTS, method = "GET") =>
    fetch(proxy.baseUrl, {
      method,
      headers: { "x-eido-connector": "simplefin", "x-eido-target": target },
    })
  const health = () =>
    getConnectorHealth(db, now()).find((row) => row.name === "simplefin")
  return {
    db,
    vault,
    upstream,
    request,
    health,
    setClock: (at: number) => {
      clock = at
    },
  }
}

function sentHeaders(upstream: ReturnType<typeof vi.fn<typeof fetch>>) {
  const init = upstream.mock.calls[0]?.[1]
  return new Headers(init?.headers)
}

describe("basic-url egress (SimpleFIN)", () => {
  test("sends the vault's access URL as a Basic header to the pinned host only", async () => {
    const { request, upstream } = await setup()
    const response = await request()
    expect(response.status).toBe(200)
    expect(upstream.mock.calls[0]?.[0]).toBe(ACCOUNTS)
    expect(sentHeaders(upstream).get("authorization")).toBe(BASIC)
  })

  test("refuses a host, method or path outside the manifest before sending", async () => {
    const { request, upstream } = await setup()
    expect(
      (await request("https://bridge.simplefin.org/simplefin/accounts")).status
    ).toBe(403)
    expect((await request(ACCOUNTS, "POST")).status).toBe(405)
    expect((await request(`https://${HOST}/simplefin/claim/abc`)).status).toBe(
      406
    )
    expect(upstream).not.toHaveBeenCalled()
  })

  test("refuses without a stored access URL, or with one for another host or path", async () => {
    for (const accessUrl of [
      undefined,
      `https://${USERINFO}@other.example.invalid/simplefin`,
      `https://${USERINFO}@beta-bridge.simplefin.org/other`,
      "https://beta-bridge.simplefin.org/simplefin",
      `http://${USERINFO}@beta-bridge.simplefin.org/simplefin`,
      `https://${["synthetic-user", MALFORMED_ESCAPE].join(":")}@beta-bridge.simplefin.org/simplefin`,
      "not a url",
    ]) {
      const { request, upstream } = await setup({ accessUrl })
      const response = await request()
      expect(response.status).toBe(424)
      expect(await response.json()).toEqual({
        reason:
          accessUrl === undefined ? "credential_missing" : "credential_invalid",
      })
      expect(upstream).not.toHaveBeenCalled()
    }
  })

  test("refuses request N+1 of the local day without sending it, and health shows the daily limit", async () => {
    const { request, upstream, health, setClock } = await setup({
      requestsPerDay: 2,
    })
    expect(health()).toEqual({
      name: "simplefin",
      health: "healthy",
      consecutiveFailures: 0,
      requestsToday: 0,
      requestLimit: 2,
    })
    expect((await request()).status).toBe(200)
    expect((await request()).status).toBe(200)
    const refused = await request()
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ reason: "daily_limit" })
    expect(upstream).toHaveBeenCalledTimes(2)
    expect(health()).toEqual({
      name: "simplefin",
      health: "degraded",
      consecutiveFailures: 0,
      lastError: "Daily limit",
      requestsToday: 2,
      requestLimit: 2,
      nextSyncAt: "2026-03-11T04:00:00.000Z",
    })
    // Local midnight in New York is 04:00 UTC: one minute before it the budget is still spent.
    setClock(Date.parse("2026-03-11T03:59:00.000Z"))
    expect((await request()).status).toBe(429)
    setClock(Date.parse("2026-03-11T04:00:00.000Z"))
    expect(health()).toEqual({
      name: "simplefin",
      health: "healthy",
      consecutiveFailures: 0,
      requestsToday: 0,
      requestLimit: 2,
    })
    expect((await request()).status).toBe(200)
    expect(upstream).toHaveBeenCalledTimes(3)
    expect(health()?.requestsToday).toBe(1)
  })

  test("a 401 or 403 disables the connector once, audits it, and sends nothing more", async () => {
    for (const status of [401, 403]) {
      const { db, request, upstream } = await setup({
        respond: () => new Response("denied", { status }),
      })
      const first = await request()
      expect(first.status).toBe(502)
      expect(await first.json()).toEqual({ reason: "grant_revoked" })
      expect((await request()).status).toBe(423)
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(
        db
          .prepare(
            "SELECT enabled, last_error FROM connectors WHERE name = 'simplefin'"
          )
          .get()
      ).toEqual({ enabled: 0, last_error: "auth_failed" })
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'grant_revoked' AND target = 'simplefin'"
          )
          .get()
      ).toEqual({ n: 1 })
    }
  })

  test("refuses a response that echoes the access URL or its password", async () => {
    for (const echo of [ACCESS_URL, PASSWORD, BASIC]) {
      const { request } = await setup({
        respond: () => new Response(`{"note":"${echo}"}`),
      })
      const response = await request()
      expect(response.status).toBe(502)
      const text = await response.text()
      expect(text).toBe('{"reason":"credential_echo"}')
    }
  })

  test("the health probe reads through the same path and reports a refused credential", async () => {
    const ok = await setup()
    const probe = egressProbe(
      { db: ok.db, vault: ok.vault, fetch: ok.upstream },
      "simplefin",
      `https://${HOST}/simplefin/accounts?balances-only=1`
    )
    expect(await probe()).toBe("ok")
    expect(sentHeaders(ok.upstream).get("authorization")).toBe(BASIC)
    const revoked = await setup({
      respond: () => new Response("", { status: 403 }),
    })
    expect(
      await egressProbe(
        { db: revoked.db, vault: revoked.vault, fetch: revoked.upstream },
        "simplefin",
        `https://${HOST}/simplefin/accounts?balances-only=1`
      )()
    ).toBe("auth_failed")
  })
})

/** What Node's fetch rejects with when the connection fails. */
const fetchFailed = (cause: Error) => new TypeError("fetch failed", { cause })
const failure = (code: string, syscall: string) =>
  Object.assign(new Error(code), { code, syscall })

describe("a read that never connected", () => {
  test("gives its request back, so hours offline do not spend the day's budget", async () => {
    let offline = true
    const { request, upstream, health, setClock } = await setup({
      requestsPerDay: 2,
      respond: () =>
        offline
          ? Promise.reject(fetchFailed(failure("ENOTFOUND", "getaddrinfo")))
          : new Response('{"errors":[],"accounts":[]}'),
    })
    for (let minute = 0; minute < 5; minute++) {
      // Each read is a minute later, past the backoff, so it is tried.
      setClock(NOON_ISH + minute * 60_000)
      expect((await request()).status).toBe(502)
    }
    expect(upstream).toHaveBeenCalledTimes(5)
    expect(health()).toMatchObject({
      requestsToday: 0,
      lastError: "unreachable",
    })
    offline = false
    setClock(NOON_ISH + 5 * 60_000)
    expect((await request()).status).toBe(200)
    expect(health()?.requestsToday).toBe(1)
  })

  test("keeps the count when the upstream may have seen the request", async () => {
    const { request, health } = await setup({
      respond: () => Promise.reject(fetchFailed(failure("ECONNRESET", "read"))),
    })
    expect((await request()).status).toBe(502)
    expect(health()?.requestsToday).toBe(1)
  })

  test("is one whose every address failed while connecting", () => {
    for (const code of [
      "ENOTFOUND",
      "EAI_AGAIN",
      "ECONNREFUSED",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "ENETDOWN",
      "ETIMEDOUT",
    ])
      expect(neverConnected(fetchFailed(failure(code, "connect")))).toBe(true)
    const both = (second: string) =>
      fetchFailed(
        new AggregateError([
          failure("ENETUNREACH", "connect"),
          failure(second, "connect"),
        ])
      )
    expect(neverConnected(both("ECONNREFUSED"))).toBe(true)
    expect(neverConnected(both("ETIMEDOUT"))).toBe(true)
    expect(neverConnected(both("ECONNRESET"))).toBe(false)
    for (const code of ["EHOSTUNREACH", "ETIMEDOUT"])
      expect(neverConnected(fetchFailed(failure(code, "write")))).toBe(false)
    // Node's fetch names no system call when it gives up on TCP or TLS; the request was not sent.
    expect(
      neverConnected(
        fetchFailed(
          Object.assign(new Error("Connect Timeout Error"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          })
        )
      )
    ).toBe(true)
    expect(neverConnected(new DOMException("aborted", "AbortError"))).toBe(
      false
    )
  })
})

describe("a pin older than the reviewed manifest", () => {
  const MOVED_HOST = "moved.example.invalid"
  const MOVED = `https://${MOVED_HOST}/simplefin/accounts`
  const moved = (version: number): ConnectorManifest => {
    const base = manifest(3, version)
    return {
      ...base,
      egress: {
        hosts: [
          { host: MOVED_HOST, methods: ["GET"], pathPrefixes: ["/simplefin"] },
        ],
      },
      operations: base.operations.map((operation) => ({
        ...operation,
        routes: [
          {
            host: MOVED_HOST,
            method: "GET" as const,
            pathPattern: "/simplefin/accounts",
          },
        ],
      })),
    }
  }

  test("is turned off for review when a read it refuses is one the reviewed manifest makes", async () => {
    const { db, request, upstream } = await setup({ reviewed: moved(2) })
    const refused = await request(MOVED)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ reason: "global_host_denied" })
    expect(getConnectorState(db, "simplefin")).toMatchObject({
      enabled: false,
      drift: { added: [], removed: [] },
    })
    expect(upstream).not.toHaveBeenCalled()
  })

  test("stays on when the reviewed manifest is no newer, or refuses the read too", async () => {
    const same = await setup({ reviewed: moved(1) })
    expect((await same.request(MOVED)).status).toBe(403)
    expect(getConnectorState(same.db, "simplefin")?.enabled).toBe(true)
    const stray = await setup({ reviewed: moved(2) })
    expect(
      (await stray.request("https://other.example.invalid/simplefin/accounts"))
        .status
    ).toBe(403)
    expect(getConnectorState(stray.db, "simplefin")?.enabled).toBe(true)
  })
})

describe("a payment due", () => {
  test("is its own code from a read and from the health probe", async () => {
    const { db, vault, upstream, request, health } = await setup({
      respond: () => new Response("Payment required", { status: 402 }),
    })
    expect((await request()).status).toBe(402)
    expect(health()?.lastError).toBe("payment_required")
    expect(
      await egressProbe(
        { db, vault, fetch: upstream, now: () => NOON_ISH },
        "simplefin",
        ACCOUNTS
      )()
    ).toBe("payment_required")
  })
})

describe("local day", () => {
  test("is the gate host's calendar day, and the budget resets at its midnight", () => {
    expect(localDay(Date.parse("2026-03-11T03:59:59.000Z"))).toBe("2026-03-10")
    expect(localDay(Date.parse("2026-03-11T04:00:00.000Z"))).toBe("2026-03-11")
    // Across the DST change the day is 23 hours long.
    expect(
      new Date(
        nextLocalMidnight(Date.parse("2026-03-08T12:00:00.000Z"))
      ).toISOString()
    ).toBe("2026-03-09T04:00:00.000Z")
    expect(
      new Date(
        nextLocalMidnight(Date.parse("2026-03-07T12:00:00.000Z"))
      ).toISOString()
    ).toBe("2026-03-08T05:00:00.000Z")
  })
})
