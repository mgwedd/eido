import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { getConnectorHealth } from "./connector-health"
import {
  GOOGLE_DAILY_REQUEST_LIMIT,
  configureGoogleDailyRequestLimit,
} from "./connector-quota"
import { openControlDb } from "./control-db"
import { startEgressProxy } from "./egress"
import { gmailProbe } from "./gmail-transport"
import {
  MAX_INLINE_WAIT_MS,
  MAX_RETRY_AFTER_MS,
  MAX_WRITE_RETRIES,
  isRateLimited,
  parseRetryAfter,
  retryDelayMs,
} from "./google-rest"
import { signedPin } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

// ADR 0014: Gmail and Drive stay on the REST API, with a persisted per-product daily request
// budget, Retry-After-aware back-off for reads (the egress proxy) and bounded retries for the
// gate's own writes. The reads and the writes share one budget per connector.

const HOST = "gmail.googleapis.com"
const NOW = Date.parse("2026-12-07T10:00:00Z")
const TOKEN = "synthetic-google-token-secret"

const manifest: ConnectorManifest = {
  name: "gmail",
  version: 1,
  description: "Synthetic Gmail",
  auth: { type: "oauth2", scopes: [] },
  egress: {
    hosts: [
      { host: HOST, methods: ["GET"], pathPrefixes: ["/gmail/v1/users/me"] },
    ],
  },
  operations: [
    {
      name: "read",
      effect: "read",
      reversibility: "reversible",
      sensitivity: "normal",
      untrustedOutput: true,
      authScopes: [],
      defaultTier: "auto",
      routes: [
        {
          host: HOST,
          method: "GET",
          pathPattern: "/gmail/v1/users/me/messages/{id}",
        },
        {
          host: HOST,
          method: "GET",
          pathPattern: "/gmail/v1/users/me/profile",
        },
      ],
    },
  ],
  triggers: [],
  ledgerMapping: { source: "mail", refField: "id" },
  health: {
    backoff: { baseMs: 1_000, maxMs: 300_000, jitter: false },
    breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 60_000 },
  },
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  // Last registered first: a proxy closes before its database, and a database before its directory.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function vaultWithToken(): Promise<InMemoryVault> {
  const vault = new InMemoryVault()
  for (const client of ["read", "write"] as const)
    await vault.set({ connector: "gmail", kind: "access_token", client }, TOKEN)
  return vault
}

type Reply = { status: number; headers?: Record<string, string>; body?: string }

/** A Google that answers from a script, then 200s, and records each call. */
function scriptedGoogle(script: Reply[] = []) {
  const queue = [...script]
  const calls: string[] = []
  const send = vi.fn<typeof fetch>((input) => {
    calls.push(input instanceof Request ? input.url : input.toString())
    const reply = queue.shift() ?? { status: 200, body: "{}" }
    return Promise.resolve(
      new Response(reply.body ?? "{}", {
        status: reply.status,
        headers: reply.headers ?? {},
      })
    )
  })
  return { send, calls }
}

async function readProxy(options: {
  db: ReturnType<typeof openControlDb>
  google: ReturnType<typeof scriptedGoogle>
  clock: { at: number }
}) {
  const proxy = await startEgressProxy({
    db: options.db,
    vault: await vaultWithToken(),
    fetch: options.google.send,
    now: () => options.clock.at,
    random: () => 0.5,
  })
  cleanups.push(() => proxy.close())
  return (id = "m1") =>
    fetch(proxy.baseUrl, {
      headers: {
        "x-eido-connector": "gmail",
        "x-eido-target": `https://${HOST}/gmail/v1/users/me/messages/${id}`,
      },
    })
}

function pinnedDb(path = ":memory:") {
  const db = openControlDb(path)
  signedPin(db, manifest, "owner")
  return db
}

const health = (db: ReturnType<typeof openControlDb>, at: number) =>
  getConnectorHealth(db, at).find((connector) => connector.name === "gmail")

describe("the daily budget on Google reads", () => {
  test("is 5,000 a day for a Google connector with no setting, and shows in connector health", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const read = await readProxy({
      db,
      google: scriptedGoogle(),
      clock: { at: NOW },
    })
    expect((await read()).status).toBe(200)
    expect(GOOGLE_DAILY_REQUEST_LIMIT).toBe(5000)
    expect(health(db, NOW)).toMatchObject({
      health: "healthy",
      requestsToday: 1,
      requestLimit: 5000,
    })
  })

  test("stops at the configured limit with daily_limit, and Google sees no further call", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    configureGoogleDailyRequestLimit(db, 3)
    const google = scriptedGoogle()
    const read = await readProxy({ db, google, clock: { at: NOW } })
    for (let call = 0; call < 3; call += 1)
      expect((await read()).status).toBe(200)
    const refused = await read()
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ reason: "daily_limit" })
    expect(google.calls).toHaveLength(3)
    expect(health(db, NOW)).toMatchObject({
      health: "degraded",
      lastError: "Daily limit",
      requestsToday: 3,
      requestLimit: 3,
    })
  })

  test("gives back a call that never connected: Google cannot have counted it", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle()
    google.send.mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("ENOTFOUND"), {
          code: "ENOTFOUND",
          syscall: "getaddrinfo",
        }),
      })
    )
    const read = await readProxy({ db, google, clock: { at: NOW } })
    expect((await read()).status).toBe(502)
    expect(health(db, NOW)).toMatchObject({
      lastError: "unreachable",
      requestsToday: 0,
    })
  })

  test("counts failed calls: three 404s spend a budget of three", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    configureGoogleDailyRequestLimit(db, 3)
    const google = scriptedGoogle([
      { status: 404 },
      { status: 404 },
      { status: 404 },
    ])
    const read = await readProxy({ db, google, clock: { at: NOW } })
    for (let call = 0; call < 3; call += 1)
      expect((await read()).status).toBe(404)
    expect((await read()).status).toBe(429)
    expect(google.calls).toHaveLength(3)
  })

  test("a restart does not reset the counter, and the next day does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-google-budget-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, "control.db")
    const first = pinnedDb(path)
    configureGoogleDailyRequestLimit(first, 3)
    const before = await readProxy({
      db: first,
      google: scriptedGoogle(),
      clock: { at: NOW },
    })
    expect((await before()).status).toBe(200)
    expect((await before()).status).toBe(200)
    first.close()

    const restarted = openControlDb(path)
    cleanups.push(() => restarted.close())
    configureGoogleDailyRequestLimit(restarted, 3)
    const google = scriptedGoogle()
    const clock = { at: NOW }
    const after = await readProxy({ db: restarted, google, clock })
    expect((await after()).status).toBe(200)
    expect((await after()).status).toBe(429)
    expect(google.calls).toHaveLength(1)

    clock.at = NOW + 2 * 24 * 3_600_000
    expect((await after()).status).toBe(200)
  })
})

describe("back-off on Google reads", () => {
  test("a 429 with Retry-After pauses the connector for that long, with no upstream call meanwhile", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([
      { status: 429, headers: { "retry-after": "120" } },
    ])
    const clock = { at: NOW }
    const read = await readProxy({ db, google, clock })
    expect((await read()).status).toBe(429)
    expect(health(db, NOW)).toMatchObject({
      health: "degraded",
      lastError: "rate_limited",
      nextAttemptAt: new Date(NOW + 120_000).toISOString(),
    })
    clock.at = NOW + 119_000
    const waiting = await read()
    expect(waiting.status).toBe(503)
    expect(await waiting.json()).toEqual({ reason: "connector_backoff" })
    expect(google.calls).toHaveLength(1)
    clock.at = NOW + 120_000
    expect((await read()).status).toBe(200)
    expect(google.calls).toHaveLength(2)
    expect(health(db, clock.at)).toMatchObject({ health: "healthy" })
  })

  test("without Retry-After the wait is the manifest's exponential back-off", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([{ status: 429 }, { status: 503 }])
    const clock = { at: NOW }
    const read = await readProxy({ db, google, clock })
    await read()
    expect(health(db, NOW)?.nextAttemptAt).toBe(
      new Date(NOW + 1_000).toISOString()
    )
    clock.at = NOW + 1_000
    await read()
    expect(health(db, clock.at)?.nextAttemptAt).toBe(
      new Date(clock.at + 2_000).toISOString()
    )
  })

  test("a huge Retry-After is capped, so no header parks the connector", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([
      { status: 503, headers: { "retry-after": "999999999" } },
    ])
    const read = await readProxy({ db, google, clock: { at: NOW } })
    await read()
    expect(health(db, NOW)?.nextAttemptAt).toBe(
      new Date(NOW + MAX_RETRY_AFTER_MS).toISOString()
    )
  })

  test("a 403 that names a rate limit backs off; a 403 for a missing scope does not", async () => {
    const limited = JSON.stringify({
      error: { errors: [{ reason: "userRateLimitExceeded" }] },
    })
    const forbidden = JSON.stringify({
      error: { errors: [{ reason: "insufficientPermissions" }] },
    })
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const clock = { at: NOW }
    const read = await readProxy({
      db,
      google: scriptedGoogle([
        { status: 403, body: forbidden },
        { status: 403, body: limited },
      ]),
      clock,
    })
    expect((await read()).status).toBe(403)
    expect(health(db, NOW)).toMatchObject({ health: "healthy" })
    expect((await read()).status).toBe(403)
    expect(health(db, NOW)).toMatchObject({
      health: "degraded",
      lastError: "rate_limited",
    })
  })
})

describe("Google writes through the gate's Gmail transport", () => {
  async function probe(
    db: ReturnType<typeof openControlDb>,
    google: ReturnType<typeof scriptedGoogle>,
    sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve())
  ) {
    const result = await gmailProbe({
      db,
      vault: await vaultWithToken(),
      fetch: google.send,
      now: () => NOW,
      random: () => 0.5,
      sleep,
    })()
    return { result, sleep }
  }

  test("a rate limit is retried after the longer of Retry-After and the back-off, and each call counts", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([
      { status: 429, headers: { "retry-after": "7" } },
      { status: 429 },
      { status: 200, body: '{"emailAddress":"owner@example.invalid"}' },
    ])
    const { result, sleep } = await probe(db, google)
    expect(result).toBe("ok")
    expect(google.calls).toHaveLength(3)
    // First retry: Retry-After 7 s beats the 750 ms exponential floor. Second: no header, so the
    // exponential wait for retry 2 (1.5 s of 2 s at half jitter).
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([7_000, 1_500])
    expect(health(db, NOW)).toMatchObject({ requestsToday: 3 })
  })

  test("retries stop after MAX_WRITE_RETRIES and the call fails", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle(
      Array.from({ length: 10 }, () => ({ status: 429 }))
    )
    const { result, sleep } = await probe(db, google)
    expect(result).toBe("unavailable")
    expect(google.calls).toHaveLength(MAX_WRITE_RETRIES + 1)
    expect(sleep).toHaveBeenCalledTimes(MAX_WRITE_RETRIES)
  })

  test("a Retry-After beyond the inline wait fails the call without sleeping", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([
      {
        status: 429,
        headers: { "retry-after": String(MAX_INLINE_WAIT_MS / 1000 + 1) },
      },
    ])
    const { result, sleep } = await probe(db, google)
    expect(result).toBe("unavailable")
    expect(google.calls).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  test("a 5xx is not retried, since a write that reached Gmail would run twice", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    const google = scriptedGoogle([
      { status: 503, headers: { "retry-after": "1" } },
    ])
    const { result, sleep } = await probe(db, google)
    expect(result).toBe("unavailable")
    expect(google.calls).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  test("an empty budget stops the call before Google, with no retry loop, and reads share it", async () => {
    const db = pinnedDb()
    cleanups.push(() => db.close())
    configureGoogleDailyRequestLimit(db, 2)
    const google = scriptedGoogle([
      { status: 429 },
      { status: 429 },
      { status: 200 },
    ])
    // The probe takes call 1 (429) and call 2 (429); the third attempt finds the budget spent and
    // never reaches Google, so the retry loop ends there.
    const { result, sleep } = await probe(db, google)
    expect(result).toBe("unavailable")
    expect(google.calls).toHaveLength(2)
    expect(sleep).toHaveBeenCalledTimes(2)
    const read = await readProxy({ db, google, clock: { at: NOW } })
    const refused = await read()
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ reason: "daily_limit" })
    expect(google.calls).toHaveLength(2)
  })
})

describe("parseRetryAfter", () => {
  test.each([
    ["30", 30_000],
    [" 5 ", 5_000],
    ["Mon, 07 Dec 2026 10:01:00 GMT", 60_000],
    ["99999999", MAX_RETRY_AFTER_MS],
  ])("%s is %i ms", (header, expected) => {
    expect(parseRetryAfter(header, NOW)).toBe(expected)
  })

  test.each([null, "", "soon", "-5", "0", "Mon, 07 Dec 2026 09:00:00 GMT"])(
    "%s is no wait",
    (header) => {
      expect(parseRetryAfter(header, NOW)).toBeUndefined()
    }
  )
})

describe("isRateLimited", () => {
  test("a 429 is, whatever the body", () => {
    expect(isRateLimited(429, "")).toBe(true)
  })

  test("a 403 is only when Google's error names a rate-limit reason", () => {
    const body = (reason: string) =>
      JSON.stringify({ error: { errors: [{ reason }] } })
    expect(isRateLimited(403, body("rateLimitExceeded"))).toBe(true)
    expect(isRateLimited(403, Buffer.from(body("dailyLimitExceeded")))).toBe(
      true
    )
    expect(isRateLimited(403, body("forbidden"))).toBe(false)
    expect(isRateLimited(403, "not json")).toBe(false)
    expect(isRateLimited(403, '{"error":"rateLimitExceeded"}')).toBe(false)
  })

  test.each([200, 404, 500, 503])("a %i is not", (status) => {
    expect(
      isRateLimited(
        status,
        '{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}'
      )
    ).toBe(false)
  })
})

describe("retryDelayMs", () => {
  test("grows with the retry number and never exceeds the inline wait without a Retry-After", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 20].map((attempt) =>
      retryDelayMs(attempt, undefined, () => 1)
    )
    expect(delays).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ])
  })

  test("jitter takes at most half of the wait", () => {
    expect(retryDelayMs(3, undefined, () => 0)).toBe(2_000)
    expect(retryDelayMs(3, undefined, () => 7)).toBe(4_000)
    expect(retryDelayMs(3, undefined, () => Number.NaN)).toBe(2_000)
  })

  test("never goes below Retry-After, and never above the cap", () => {
    expect(retryDelayMs(1, 9_000, () => 0)).toBe(9_000)
    expect(retryDelayMs(1, 10 * MAX_RETRY_AFTER_MS, () => 0)).toBe(
      MAX_RETRY_AFTER_MS
    )
  })
})
