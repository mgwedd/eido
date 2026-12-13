import { afterEach, describe, expect, test } from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { claimSimpleFin } from "./connect/simplefin-claim"
import { getConnectorHealth } from "./connector-health"
import { openControlDb } from "./control-db"
import { startEgressProxy } from "./egress"
import {
  createFakeSimpleFin,
  FAKE_SIMPLEFIN_HOST,
} from "./fakes/fake-simplefin.test-support"
import type { FakeSimpleFinOptions } from "./fakes/fake-simplefin.test-support"
import { signedPin } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

// The gate's SimpleFIN path end to end against the fake Bridge (#1096): claim the setup token,
// store the access URL, read through the egress proxy. The proxy's own rules have stub-based tests
// in egress-basic-url.test.ts; these use a Bridge that enforces its documented limits itself.

const ACCESS_KEY = {
  connector: "simplefin",
  kind: "api_key",
  client: "read",
} as const
const NOON = Date.parse("2026-03-10T12:00:00.000Z")
const SECONDS = Math.floor(NOON / 1000)
const DAY = 86_400

function manifest(requestsPerDay: number): ConnectorManifest {
  return {
    name: "simplefin",
    version: 1,
    description: "Synthetic bank reads",
    auth: { type: "basic-url", scopes: [] },
    egress: {
      hosts: [
        {
          host: FAKE_SIMPLEFIN_HOST,
          methods: ["GET"],
          pathPrefixes: ["/simplefin"],
        },
      ],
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
          {
            host: FAKE_SIMPLEFIN_HOST,
            method: "GET",
            pathPattern: "/simplefin/accounts",
          },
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

/** Claims the fake's setup token into a vault, as `connect simplefin` does, then starts the proxy. */
async function connected(
  bridge: FakeSimpleFinOptions = {},
  gateRequestsPerDay = 24
) {
  const fake = createFakeSimpleFin({ now: () => NOON, ...bridge })
  const claimed = await claimSimpleFin(fake.setupToken, fake.fetch)
  if (!claimed.ok) throw new Error(`claim failed: ${claimed.reason}`)
  const db = openControlDb(":memory:")
  signedPin(db, manifest(gateRequestsPerDay))
  const vault = new InMemoryVault()
  await vault.set(ACCESS_KEY, claimed.accessUrl)
  const proxy = await startEgressProxy({
    db,
    vault,
    fetch: fake.fetch,
    now: () => NOON,
  })
  cleanups.push(async () => {
    await proxy.close()
    db.close()
  })
  const read = (query = "") =>
    fetch(proxy.baseUrl, {
      method: "GET",
      headers: {
        "x-eido-connector": "simplefin",
        "x-eido-target": `https://${FAKE_SIMPLEFIN_HOST}/simplefin/accounts${query}`,
      },
    })
  const stored = () =>
    db
      .prepare("SELECT enabled, last_error FROM connectors WHERE name = ?")
      .get("simplefin")
  return { fake, db, read, stored }
}

describe("claim, store, read", () => {
  test("a claimed access URL reads accounts through the proxy, and the Bridge saw the credential", async () => {
    const { fake, read } = await connected()
    const response = await read(`?start-date=${SECONDS - 30 * DAY}`)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(JSON.parse(body)).toMatchObject({
      errors: [],
      accounts: [{ id: "ACT-checking-1" }, { id: "ACT-savings-1" }],
    })
    // One claim, one authorised read; the credential is not in what core would get back.
    expect(
      fake.calls.map((call) => [call.method, call.authorized, call.status])
    ).toEqual([
      ["POST", false, 200],
      ["GET", true, 200],
    ])
    expect(body).not.toContain("synthetic-sfin")
  })

  test("the gate refuses request 25 of the day itself, so Bridge never sees it", async () => {
    const { fake, read } = await connected({ dailyLimit: 24 })
    for (let call = 1; call <= 24; call += 1)
      expect((await read()).status).toBe(200)
    const refused = await read()
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ reason: "daily_limit" })
    const reads = fake.calls.filter((call) => call.method === "GET")
    expect(reads).toHaveLength(24)
    expect(reads.every((call) => call.status === 200)).toBe(true)
  })
})

describe("when Bridge's own limit trips before the gate's", () => {
  // The gate budget is configurable and Bridge's is not, so they can drift apart. Whatever status
  // Bridge uses must reach core as an ordinary failure and must not disable the connector. Which
  // status it really is, is only known from a live account (#547); 403 is not tried here because
  // the proxy reads any 401 or 403 as a revoked credential. A 429 backs the connector off
  // (`rate_limited`, honouring Retry-After); a 402 (payment due) backs it off as `unavailable`.
  for (const [status, lastError] of [
    [402, "unavailable"],
    [429, "rate_limited"],
  ] as const) {
    test(`status ${String(status)} passes through, the connector stays enabled and a later day works`, async () => {
      const { fake, read, stored } = await connected(
        { dailyLimit: 2, limitStatus: status },
        100
      )
      expect((await read()).status).toBe(200)
      expect((await read()).status).toBe(200)
      const refused = await read()
      expect(refused.status).toBe(status)
      expect(JSON.parse(await refused.text())).toMatchObject({
        errors: [expect.stringMatching(/limit of 2/)],
      })
      expect(stored()).toEqual({ enabled: 1, last_error: lastError })
      expect(fake.calls.at(-1)).toMatchObject({ authorized: true, status })
    })
  }
})

describe("the date range", () => {
  test("a 90-day range is answered, and 91 days comes back as Bridge's error without disabling anything", async () => {
    const { read, stored } = await connected()
    expect(
      (await read(`?start-date=${SECONDS - 90 * DAY}&end-date=${SECONDS}`))
        .status
    ).toBe(200)
    const refused = await read(
      `?start-date=${SECONDS - 91 * DAY}&end-date=${SECONDS}`
    )
    expect(refused.status).toBe(400)
    expect(JSON.parse(await refused.text())).toMatchObject({
      errors: [expect.stringMatching(/longer than 90 days/)],
    })
    expect(stored()).toEqual({ enabled: 1, last_error: null })
  })
})

describe("a credential Bridge revokes", () => {
  test("disables the connector once with auth_failed, audited, and the proxy stops sending", async () => {
    const { fake, db, read, stored } = await connected()
    fake.revoke()
    const first = await read()
    expect(first.status).toBe(502)
    expect(await first.json()).toEqual({ reason: "grant_revoked" })
    expect((await read()).status).toBe(423)
    expect(stored()).toEqual({ enabled: 0, last_error: "auth_failed" })
    expect(fake.calls.filter((call) => call.method === "GET")).toHaveLength(1)
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'grant_revoked' AND target = 'simplefin'"
        )
        .get()
    ).toEqual({ n: 1 })
    expect(
      getConnectorHealth(db, NOON).find((row) => row.name === "simplefin")
        ?.health
    ).not.toBe("healthy")
  })
})
