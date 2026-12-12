import { generateKeyPairSync } from "node:crypto"
import { connect as http2Connect } from "node:http2"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeApns } from "./fakes/fake-apns.test-support"
import type { Handler, Reply } from "./http"
import { propose } from "./intents"
import { phoneHandler } from "./phone-routes"
import { createApnsSender } from "./push-apns"
import { createPushNotifier } from "./push-notify"
import { SESSION_COOKIE, startSession } from "./sessions"
import { auditRows, sample, setup, WEBAUTHN } from "./test-fixtures"

// #1199 end to end on the real wire: two enrolled devices register their tokens through the phone
// route, one signs out through the removal route, and the next pending-approval push reaches the
// fake APNs server (a real HTTP/2 server) only for the device that stayed.

const HOST = "eido.example.invalid"
const NOW = new Date("2030-01-01T12:00:00Z")
const SIGNED_OUT = "ab".repeat(32)
const STAYED = "cd".repeat(32)

const cleanups: Array<() => unknown> = []
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }))
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function post(
  handler: Handler,
  path: string,
  cookie: string,
  body: unknown
): Promise<Reply> {
  return Promise.resolve(
    handler({
      method: "POST",
      path: `/api/gate${path}`,
      query: new URLSearchParams(),
      headers: { host: HOST, contentType: "application/json", cookie },
      body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
    })
  )
}

describe.skipIf(process.platform === "win32")(
  "APNs token removal on the real wire (#1199)",
  () => {
    it("sends a later push to the device that stayed and nothing to the one that signed out", async () => {
      const s = setup()
      cleanups.push(() => s.cleanup())
      const sessionOf = (credentialId: string) => {
        s.db
          .prepare(
            "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'key', 0, ?, NULL, 'device')"
          )
          .run(credentialId, NOW.toISOString())
        return `${SESSION_COOKIE}=${startSession(s.db, credentialId, NOW).token}`
      }
      const handler = phoneHandler({
        gate: () => ({
          db: s.db,
          policy: s.policy,
          webAuthn: WEBAUTHN,
          apns: true,
        }),
        allowedHosts: [HOST],
        basePath: "/api/gate",
        now: () => NOW,
      })
      const leaving = sessionOf("dev-leaving")
      const staying = sessionOf("dev-staying")
      for (const [cookie, token] of [
        [leaving, SIGNED_OUT],
        [staying, STAYED],
      ] as const)
        expect(
          (await post(handler, "/push/apns", cookie, { token })).status
        ).toBe(201)
      const removed = await post(handler, "/push/apns/remove", leaving, {})
      expect([removed.status, removed.body]).toEqual([200, { removed: 1 }])

      const fake = await fakeApns(() => ({ status: 200 }))
      cleanups.push(fake.close)
      const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString()
      const sender = createApnsSender({
        key: () => Promise.resolve(pem),
        teamId: "ABCDE12345",
        keyId: "ZYXWV98765",
        topic: "com.example.eido",
        environment: "production",
        connect: () => http2Connect(fake.url),
      })
      cleanups.push(() => sender.close())
      const clock = { time: 1_000 }
      const notifier = createPushNotifier({
        db: s.db,
        now: () => clock.time,
        subject: "mailto:ops@example.invalid",
        privateKey: () => Promise.reject(new Error("no web push here")),
        fetch: () => Promise.reject(new Error("no web push here")),
        apns: sender,
      })
      cleanups.push(() => notifier.close())

      const proposed = propose(s.db, s.policy, {
        intent: sample("email.send"),
        origin: "reactive",
      })
      if (!proposed.ok) throw new Error("the sample intent was refused")
      notifier.notifyPending()
      clock.time = 61_000
      expect(await notifier.flushDue()).toBe(true)

      expect(fake.requests.map((seen) => seen.headers[":path"])).toEqual([
        `/3/device/${STAYED}`,
      ])
      expect(fake.requests[0]?.body).toContain(`"id":"${proposed.intentId}"`)
      expect(
        auditRows(s.db)
          .map((row) => row.action)
          .filter((action) => action.startsWith("push.apns_"))
      ).toEqual([
        "push.apns_registered",
        "push.apns_registered",
        "push.apns_removed",
        "push.apns_pending_sent.200",
      ])
    }, 30_000)
  }
)
