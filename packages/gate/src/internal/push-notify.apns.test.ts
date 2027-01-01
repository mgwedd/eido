import { randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { apnsTokens, registerApnsToken } from "./apns-tokens"
import { propose } from "./intents"
import type { ApnsResponse, ApnsSend, ApnsSender } from "./push-apns"
import { createPushNotifier } from "./push-notify"
import { auditRows, loggedText, sample, setup } from "./test-fixtures"

type Call = {
  token: string
  payload: string
  expiresAt: number
  collapseId: string
}

/** An APNs sender that records each send and answers from a script; the HTTP side is push-apns.test.ts. */
function scripted(answer: (call: Call) => ApnsSend) {
  const calls: Call[] = []
  let closed = 0
  const sender: ApnsSender = {
    send: (token, payload, expiresAt, collapseId) => {
      const call = { token, payload, expiresAt, collapseId }
      calls.push(call)
      return Promise.resolve(answer(call))
    },
    close: () => {
      closed++
    },
  }
  return { sender, calls, closed: () => closed }
}

const answered = (status: number, reason?: string): ApnsSend => ({
  kind: "answered",
  response: (reason === undefined
    ? { status }
    : { status, reason }) satisfies ApnsResponse,
})

function device(db: DatabaseSync, id: string): string {
  db.prepare(
    "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'key', 0, ?, NULL, 'device')"
  ).run(id, new Date().toISOString())
  return id
}

/** A payload as the device would read it. */
function parsed(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("payload is not an object")
  return Object.fromEntries(Object.entries(value))
}

const newToken = () => randomBytes(32).toString("hex")

function notifierFor(
  s: ReturnType<typeof setup>,
  sender: ApnsSender,
  clock: { time: number },
  onApnsKey?: (accepted: boolean) => void
) {
  return createPushNotifier({
    db: s.db,
    now: () => clock.time,
    subject: "mailto:ops@example.invalid",
    privateKey: () => Promise.reject(new Error("no web push in this test")),
    fetch: () => Promise.reject(new Error("no web push in this test")),
    apns: sender,
    ...(onApnsKey === undefined ? {} : { onApnsKey }),
  })
}

function propose1(s: ReturnType<typeof setup>): string {
  const proposed = propose(s.db, s.policy, {
    intent: sample("email.send"),
    origin: "reactive",
  })
  if (!proposed.ok) throw new Error("the sample intent was refused")
  return proposed.intentId
}

/** Pins an intent's creation time and state, so "newest pending" does not hang on insert order. */
function pin(
  db: DatabaseSync,
  id: string,
  createdAt: string,
  state = "pending"
): void {
  db.prepare("UPDATE intents SET created_at = ?, state = ? WHERE id = ?").run(
    createdAt,
    state,
    id
  )
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }))
afterEach(() => vi.useRealTimers())

describe("APNs fan-out of the push events", () => {
  it.each([
    [200, true],
    [410, true],
    [403, false],
  ])(
    "says from a %i whether Apple takes the key: %s",
    async (status, taken) => {
      const s = setup()
      registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
      const keys: boolean[] = []
      const notifier = notifierFor(
        s,
        scripted(() => answered(status, "Reason")).sender,
        { time: 1_000 },
        (accepted) => keys.push(accepted)
      )
      try {
        await notifier.notifyExecution("refused")
        expect(keys).toEqual([taken])
      } finally {
        notifier.close()
        s.cleanup()
      }
    }
  )

  it("sends a pending approval to each live device token with only a category and an id", async () => {
    const s = setup()
    const first = newToken()
    const second = newToken()
    registerApnsToken(s.db, device(s.db, "dev-a"), first)
    registerApnsToken(s.db, device(s.db, "dev-b"), second)
    const clock = { time: 1_000 }
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, clock)
    try {
      propose1(s)
      notifier.notifyPending()
      clock.time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(apns.calls.map((c) => c.token).sort()).toEqual(
        [first, second].sort()
      )
      for (const call of apns.calls) {
        const payload = parsed(call.payload)
        expect(Object.keys(payload).sort()).toEqual([
          "aps",
          "category",
          "id",
          "v",
        ])
        expect(payload["category"]).toBe("approval_waiting")
        // 12 hours from the send, as Web Push's ttl.
        expect(call.expiresAt).toBe(61 + 43_200)
        // A newer one takes its place while the phone is out of reach.
        expect(call.collapseId).toBe("approval_waiting")
      }
      const rows = auditRows(s.db).filter((row) =>
        row.action.startsWith("push.apns_")
      )
      expect(rows.map((row) => row.action)).toEqual([
        "push.apns_registered",
        "push.apns_registered",
        "push.apns_pending_sent.200",
        "push.apns_pending_sent.200",
      ])
      // Neither a token nor a payload is in the log.
      for (const token of [first, second])
        expect(loggedText(s.db)).not.toContain(token)
      expect(loggedText(s.db)).not.toContain("approval_waiting")
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("names the newest pending approval in the payload when several wait (#1199)", async () => {
    const s = setup()
    const first = newToken()
    const second = newToken()
    registerApnsToken(s.db, device(s.db, "dev-a"), first)
    registerApnsToken(s.db, device(s.db, "dev-b"), second)
    const clock = { time: 1_000 }
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, clock)
    try {
      const older = propose1(s)
      const newest = propose1(s)
      const oldest = propose1(s)
      const settled = propose1(s)
      pin(s.db, oldest, "2026-01-01T00:00:00.000Z")
      pin(s.db, older, "2026-01-02T00:00:00.000Z")
      pin(s.db, newest, "2026-01-03T00:00:00.000Z")
      // Newer still, but no longer waiting: a tap must not open it.
      pin(s.db, settled, "2026-01-04T00:00:00.000Z", "rejected")
      notifier.notifyPending()
      clock.time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(apns.calls).toHaveLength(2)
      for (const call of apns.calls) {
        const payload = parsed(call.payload)
        expect(payload["id"]).toBe(newest)
        // Still no count, intent or text next to the id.
        expect(Object.keys(payload).sort()).toEqual([
          "aps",
          "category",
          "id",
          "v",
        ])
        expect(call.payload).not.toContain("email")
      }
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends nothing for a window that closed with no approval waiting", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const clock = { time: 1_000 }
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, clock)
    try {
      notifier.notifyPending()
      clock.time = 61_000
      expect(await notifier.flushDue()).toBe(true)
      expect(apns.calls).toEqual([])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends a recovery alert at once, and the same payload for every execution outcome", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyRecovery()
      await notifier.notifyExecution("refused")
      await notifier.notifyExecution("failed")
      await notifier.notifyExecution("unknown")
      const payloads = apns.calls.map((call) => parsed(call.payload))
      expect(payloads.map((p) => p["category"])).toEqual([
        "recovery_started",
        "execution_not_run",
        "execution_not_run",
        "execution_not_run",
      ])
      // The outcome is not in any of the three execution payloads.
      for (const payload of payloads.slice(1))
        expect(Object.keys(payload).sort()).toEqual([
          "aps",
          "category",
          "id",
          "v",
        ])
      expect(
        JSON.stringify(payloads.slice(1)).match(/refused|failed|unknown/)
      ).toBeNull()
      expect(
        auditRows(s.db)
          .map((row) => row.action)
          .filter(
            (action) =>
              action.startsWith("push.apns_") &&
              action !== "push.apns_registered"
          )
      ).toEqual([
        "push.apns_recovery_sent.200",
        "push.apns_execution_sent.200",
        "push.apns_execution_sent.200",
        "push.apns_execution_sent.200",
      ])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends a stopped connector as its own category, naming no connector", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyConnectorStopped()
      expect(apns.calls).toHaveLength(1)
      const [call] = apns.calls
      const { id, ...rest } = parsed(call?.payload ?? "")
      expect(id).toMatch(/^[0-9a-f-]{36}$/)
      expect(rest).toEqual({
        aps: {
          alert: { "loc-key": "connector_stopped" },
          category: "connector_stopped",
          "mutable-content": 1,
        },
        v: 1,
        category: "connector_stopped",
      })
      expect(auditRows(s.db).at(-1)?.action).toBe(
        "push.apns_connector_sent.200"
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends a routine's alert as a category of its own", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyRoutine("not_run")
      expect(parsed(apns.calls[0]?.payload ?? "")).toMatchObject({
        aps: { alert: { "loc-key": "routine_not_run" } },
        category: "routine_not_run",
      })
      expect(auditRows(s.db).at(-1)?.action).toBe(
        "push.apns_routine_not_run_sent.200"
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends many changes as their own category, with the id of the run and no more", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyManyChanges({
        party: "claude",
        area: "todos",
        run: "run-1",
      })
      expect(parsed(apns.calls[0]?.payload ?? "")).toEqual({
        aps: {
          alert: { "loc-key": "many_changes" },
          category: "many_changes",
          "mutable-content": 1,
        },
        v: 1,
        category: "many_changes",
        id: "run-1",
      })
      expect(auditRows(s.db).at(-1)?.action).toBe("push.apns_changes_sent.200")
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it.each([
    [410, undefined, "push.apns_recovery_gone.410"],
    [400, "BadDeviceToken", "push.apns_recovery_gone.400"],
  ])(
    "removes a token APNs answers %i %s, with an audited removal, and stops sending to it",
    async (status, reason, action) => {
      const s = setup()
      const dead = newToken()
      const alive = newToken()
      registerApnsToken(s.db, device(s.db, "dev-dead"), dead)
      registerApnsToken(s.db, device(s.db, "dev-alive"), alive)
      const apns = scripted((call) =>
        call.token === dead ? answered(status, reason) : answered(200)
      )
      const notifier = notifierFor(s, apns.sender, { time: 5_000 })
      try {
        await notifier.notifyRecovery()
        expect(apnsTokens(s.db).map((t) => t.token)).toEqual([alive])
        const actions = auditRows(s.db).map((row) => row.action)
        expect(actions).toContain(action)
        expect(actions).toContain("push.apns_removed")
        apns.calls.length = 0
        await notifier.notifyRecovery()
        expect(apns.calls.map((c) => c.token)).toEqual([alive])
      } finally {
        notifier.close()
        s.cleanup()
      }
    }
  )

  it.each([
    ["a 400 for another reason", answered(400, "PayloadEmpty"), "failed.400"],
    ["a 429", answered(429, "TooManyRequests"), "failed.429"],
    ["a 503", answered(503, "ServiceUnavailable"), "failed.503"],
    ["no answer", { kind: "failed" } as const, "failed.error"],
    ["no provider key", { kind: "unavailable" } as const, "unavailable"],
  ])("keeps the token after %s and audits it", async (_name, answer, tail) => {
    const s = setup()
    const token = newToken()
    registerApnsToken(s.db, device(s.db, "dev-a"), token)
    const apns = scripted(() => answer)
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyRecovery()
      expect(apnsTokens(s.db).map((t) => t.token)).toEqual([token])
      expect(auditRows(s.db).map((row) => row.action)).toContain(
        `push.apns_recovery_${tail}`
      )
      expect(auditRows(s.db).map((row) => row.action)).not.toContain(
        "push.apns_removed"
      )
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("never sends to a device that was revoked, even before its token is marked", async () => {
    const s = setup()
    const live = newToken()
    const revoked = newToken()
    registerApnsToken(s.db, device(s.db, "dev-live"), live)
    registerApnsToken(s.db, device(s.db, "dev-revoked"), revoked)
    s.db
      .prepare(
        "UPDATE credentials SET revoked_at = ? WHERE credential_id = 'dev-revoked'"
      )
      .run(new Date().toISOString())
    const apns = scripted(() => answered(200))
    const notifier = notifierFor(s, apns.sender, { time: 5_000 })
    try {
      await notifier.notifyRecovery()
      expect(apns.calls.map((c) => c.token)).toEqual([live])
    } finally {
      notifier.close()
      s.cleanup()
    }
  })

  it("sends no APNs push when none is configured, and closes the sender with the notifier", async () => {
    const s = setup()
    registerApnsToken(s.db, device(s.db, "dev-a"), newToken())
    const withoutApns = createPushNotifier({
      db: s.db,
      now: () => 5_000,
      subject: "mailto:ops@example.invalid",
      privateKey: () => Promise.reject(new Error("no web push in this test")),
      fetch: () => Promise.reject(new Error("no web push in this test")),
    })
    try {
      await withoutApns.notifyRecovery()
      expect(
        auditRows(s.db).filter(
          (row) =>
            row.action.startsWith("push.apns_") &&
            row.action !== "push.apns_registered"
        )
      ).toEqual([])
    } finally {
      withoutApns.close()
    }
    const apns = scripted(() => answered(200))
    notifierFor(s, apns.sender, { time: 5_000 }).close()
    expect(apns.closed()).toBe(1)
    s.cleanup()
  })
})
