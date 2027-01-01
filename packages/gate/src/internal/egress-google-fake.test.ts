import { afterEach, describe, expect, test } from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { payloadHash } from "./canonical"
import { getConnectorHealth } from "./connector-health"
import { openControlDb } from "./control-db"
import { startEgressProxy } from "./egress"
import {
  createFakeClock,
  createFakeGoogleOAuth,
} from "./fakes/fake-google-oauth.test-support"
import type { FakeGoogleClient } from "./fakes/fake-google-oauth.test-support"
import { signedPin } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

// #39 and #812 against a Google that expires Testing-status refresh tokens after seven days: the
// gate's read client refreshes on days 0, 1, 8, 14 and 30, and a dead grant shows as revoked and
// disabled once, not as an error loop. egress.test.ts covers the proxy's refresh rules with
// scripted answers; here the token endpoint decides from its own clock.

const HOST = "gmail.googleapis.com"
const READ = { connector: "mail", client: "read" } as const
const TESTING: FakeGoogleClient = {
  clientId: "synthetic-testing-client",
  clientSecret: "synthetic-testing-secret",
  status: "testing",
}
const PRODUCTION: FakeGoogleClient = {
  clientId: "synthetic-production-client",
  clientSecret: "synthetic-production-secret",
  status: "production",
}

const manifest: ConnectorManifest = {
  name: "mail",
  version: 1,
  description: "Synthetic mail",
  auth: { type: "oauth2", scopes: [] },
  egress: {
    hosts: [{ host: HOST, methods: ["GET"], pathPrefixes: ["/gmail"] }],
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
      ],
    },
  ],
  triggers: [],
  ledgerMapping: { source: "mail", refField: "id" },
  health: {
    backoff: { baseMs: 1, maxMs: 2, jitter: false },
    breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 10 },
  },
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A connected read client: a refresh token issued on day 0 to `client`, stored in the vault. */
async function connected(client: FakeGoogleClient) {
  const clock = createFakeClock()
  const google = createFakeGoogleOAuth({
    now: clock.now,
    clients: [TESTING, PRODUCTION],
  })
  const db = openControlDb(":memory:")
  signedPin(db, manifest, "owner")
  const vault = new InMemoryVault()
  await vault.set(
    { ...READ, kind: "refresh_token" },
    google.issueRefreshToken(client.clientId)
  )
  await vault.set({ ...READ, kind: "api_key" }, client.clientSecret)
  const proxy = await startEgressProxy({
    db,
    vault,
    fetch: google.fetch,
    clientIds: { mail: client.clientId },
    now: clock.now,
  })
  cleanups.push(async () => {
    await proxy.close()
    db.close()
  })
  const read = () =>
    fetch(proxy.baseUrl, {
      method: "GET",
      headers: {
        "x-eido-connector": "mail",
        "x-eido-target": `https://${HOST}/gmail/v1/users/me/messages/m1`,
      },
    })
  const stored = () =>
    db
      .prepare(
        "SELECT enabled, health, last_error FROM connectors WHERE name = 'mail'"
      )
      .get()
  const revocations = () =>
    db
      .prepare(
        "SELECT actor, target, detail_hash FROM audit_log WHERE action = 'grant_revoked'"
      )
      .all()
  return { clock, google, db, vault, read, stored, revocations }
}

const REVOKED = { enabled: 0, health: "open", last_error: "auth_failed" }

describe("a Testing-status client (#39)", () => {
  test.each([0, 1])("reads on day %i", async (day) => {
    const { clock, google, read, stored } = await connected(TESTING)
    clock.setDay(day)
    const response = await read()
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(google.apiBody)
    expect(stored()).toMatchObject({ enabled: 1 })
  })

  test.each([8, 14, 30])(
    "on day %i the grant is revoked and the connector disabled",
    async (day) => {
      const { clock, google, read, stored, revocations } =
        await connected(TESTING)
      clock.setDay(day)
      const response = await read()
      expect(response.status).toBe(502)
      expect(await response.json()).toEqual({ reason: "grant_revoked" })
      expect(stored()).toEqual(REVOKED)
      expect(revocations()).toEqual([
        {
          actor: "system",
          target: "mail",
          detail_hash: payloadHash({
            errorClass: "invalid_grant",
            client: "read",
          }),
        },
      ])
      expect(google.tokenCalls().map((call) => call.outcome)).toEqual([
        "invalid_grant",
      ])
    }
  )

  test("a revoked connector is refused at the gate: no error loop, no more calls to Google", async () => {
    const { clock, google, read, revocations } = await connected(TESTING)
    clock.setDay(8)
    expect((await read()).status).toBe(502)
    const callsAfterRevocation = google.calls.length
    for (let attempt = 0; attempt < 5; attempt++)
      expect((await read()).status).toBe(423)
    expect(google.calls).toHaveLength(callsAfterRevocation)
    expect(revocations()).toHaveLength(1)
  })

  test("core is told what its health skip needs: open, auth_failed, no retry deadline", async () => {
    const { clock, db, read } = await connected(TESTING)
    clock.setDay(8)
    await read()
    // core's createHealthAwareSync skips an open connector with no nextAttemptAt (see
    // packages/core/src/connectors/health-aware-sync.test.ts, "an auth-disabled open connector").
    expect(getConnectorHealth(db, clock.now())).toEqual([
      {
        name: "mail",
        health: "open",
        consecutiveFailures: 0,
        lastError: "auth_failed",
      },
    ])
  })

  test("the refresh token outlives revocation in the vault, and no secret reaches the audit log", async () => {
    const { clock, db, vault, read } = await connected(TESTING)
    clock.setDay(8)
    const body = await (await read()).text()
    const audit = JSON.stringify(db.prepare("SELECT * FROM audit_log").all())
    for (const secret of [
      TESTING.clientSecret,
      (await vault.get({ ...READ, kind: "refresh_token" })) ?? "missing",
    ]) {
      expect(body).not.toContain(secret)
      expect(audit).not.toContain(secret)
    }
  })
})

describe("a production client (#39 control)", () => {
  test.each([0, 1, 8, 14, 30])(
    "still reads on day %i with the connector enabled",
    async (day) => {
      const { clock, google, read, stored, revocations } =
        await connected(PRODUCTION)
      clock.setDay(day)
      const response = await read()
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(google.apiBody)
      expect(stored()).toMatchObject({ enabled: 1 })
      expect(revocations()).toEqual([])
    }
  )

  test("the user revoking access in their Google account still disables it", async () => {
    const { clock, google, vault, read, stored, revocations } =
      await connected(PRODUCTION)
    clock.setDay(1)
    const refreshToken = await vault.get({ ...READ, kind: "refresh_token" })
    if (refreshToken === undefined) throw new Error("refresh token not stored")
    google.revokeRefreshToken(refreshToken)
    expect((await read()).status).toBe(502)
    expect(stored()).toEqual(REVOKED)
    expect(revocations()).toHaveLength(1)
  })
})

describe("a wrong client secret is not a revoked grant", () => {
  test("invalid_client is a temporary failure: the connector stays enabled", async () => {
    const { vault, read, stored, revocations } = await connected(PRODUCTION)
    await vault.set({ ...READ, kind: "api_key" }, "synthetic-wrong-secret")
    const response = await read()
    expect(await response.json()).toEqual({ reason: "token_refresh_failed" })
    expect(stored()).toMatchObject({ enabled: 1 })
    expect(revocations()).toEqual([])
  })
})
