import { afterEach, describe, expect, it, vi } from "vitest"
import type { ConnectorManifest } from "@eido/schemas"
import { openControlDb } from "./control-db"
import {
  beginConnectorRead,
  disableConnectorAfterAuthFailure,
  getConnectorHealth,
  markConnectorSessionUnavailable,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
  releaseConnectorProbe,
} from "./connector-health"
import { onConnectorStopped } from "./connector-stopped"
import { MAIL_OPS, manifest, signedPin } from "./test-fixtures"

const databases: ReturnType<typeof openControlDb>[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function setup(jitter = false): ReturnType<typeof openControlDb> {
  const db = openControlDb(":memory:")
  databases.push(db)
  const mail: ConnectorManifest = {
    ...manifest("mail", MAIL_OPS),
    health: {
      backoff: { baseMs: 10, maxMs: 30, jitter },
      breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 20 },
    },
  }
  signedPin(db, mail)
  return db
}

function failRead(
  db: ReturnType<typeof openControlDb>,
  at: number,
  attempt = beginConnectorRead(db, "mail", at)
): void {
  recordConnectorReadFailure(db, "mail", "handshake_failed", attempt, at)
}

describe("gate-owned connector health", () => {
  it("backs off while degraded, opens at the threshold, and admits one due probe", () => {
    const db = setup()
    failRead(db, 1_000)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "degraded",
      consecutiveFailures: 1,
      nextAttemptAt: new Date(1_010).toISOString(),
    })
    expect(beginConnectorRead(db, "mail", 1_009)).toMatchObject({
      allowed: false,
      reason: "connector_backoff",
    })
    failRead(db, 1_010)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "degraded",
      consecutiveFailures: 2,
      nextAttemptAt: new Date(1_030).toISOString(),
    })
    expect(beginConnectorRead(db, "mail", 1_029).allowed).toBe(false)
    failRead(db, 1_030)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "open",
      consecutiveFailures: 3,
      nextAttemptAt: new Date(1_060).toISOString(),
    })
    expect(beginConnectorRead(db, "mail", 1_059).allowed).toBe(false)
    const probe = beginConnectorRead(db, "mail", 1_060)
    expect(probe).toMatchObject({ allowed: true, probe: true })
    expect(beginConnectorRead(db, "mail", 1_060).allowed).toBe(false)
    recordConnectorReadSuccess(db, "mail", probe)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "healthy",
      consecutiveFailures: 0,
    })
  })

  it("records the time of a successful read and leaves it unset before one", () => {
    const db = setup()
    const lastSuccess = () =>
      db
        .prepare("SELECT last_success_at FROM connectors WHERE name = 'mail'")
        .get()?.["last_success_at"]
    expect(lastSuccess()).toBeNull()
    failRead(db, 1_000)
    expect(lastSuccess()).toBeNull()
    recordConnectorReadSuccess(
      db,
      "mail",
      beginConnectorRead(db, "mail", 1_010),
      1_020
    )
    expect(lastSuccess()).toBe(new Date(1_020).toISOString())
  })

  it("reopens after a failed probe with a longer capped delay", () => {
    const db = setup()
    failRead(db, 1_000)
    failRead(db, 1_010)
    failRead(db, 1_030)
    const probe = beginConnectorRead(db, "mail", 1_060)
    recordConnectorReadFailure(db, "mail", "timeout", probe, 1_060)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "open",
      consecutiveFailures: 4,
      lastError: "timeout",
      nextAttemptAt: new Date(1_090).toISOString(),
    })
  })

  it("waits no longer than the first probe after a read that never left this Mac", () => {
    const db = setup()
    const failAt = (
      at: number,
      code: "unreachable" | "handshake_failed"
    ): number => {
      const attempt = beginConnectorRead(db, "mail", at)
      expect(attempt.allowed).toBe(true)
      recordConnectorReadFailure(db, "mail", code, attempt, at)
      return Date.parse(getConnectorHealth(db)[0]?.nextAttemptAt ?? "") - at
    }
    // The breaker still opens at the third failure; only the wait stops growing at 20.
    expect(failAt(1_000, "unreachable")).toBe(10)
    expect(failAt(2_000, "unreachable")).toBe(20)
    expect(failAt(3_000, "unreachable")).toBe(20)
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
    expect(failAt(4_000, "unreachable")).toBe(20)
    // A service that was reached is spared as before.
    expect(failAt(5_000, "handshake_failed")).toBe(30)
  })

  it("asks an app that was not open again as soon as the first probe allows", () => {
    const db = setup()
    for (const at of [1_000, 2_000, 3_000, 4_000]) {
      const attempt = beginConnectorRead(db, "mail", at)
      recordConnectorReadFailure(db, "mail", "not_open", attempt, at)
    }
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "open",
      lastError: "not_open",
      nextAttemptAt: new Date(4_020).toISOString(),
    })
  })

  it("counts Bridge not answering as staying on this Mac, since it reads from no host", () => {
    const db = openControlDb(":memory:")
    databases.push(db)
    signedPin(db, {
      ...manifest("mail", MAIL_OPS),
      egress: { hosts: [] },
      health: {
        backoff: { baseMs: 10, maxMs: 30, jitter: false },
        breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 20 },
      },
    })
    for (const at of [1_000, 2_000, 3_000, 4_000]) failRead(db, at)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "open",
      consecutiveFailures: 4,
      nextAttemptAt: new Date(4_020).toISOString(),
    })
  })

  it("keeps jitter bounded by the exponential cap", () => {
    const db = setup(true)
    const attempt = beginConnectorRead(db, "mail", 4_000)
    recordConnectorReadFailure(
      db,
      "mail",
      "handshake_failed",
      attempt,
      4_000,
      () => 0.5
    )
    expect(getConnectorHealth(db)[0]?.nextAttemptAt).toBe(
      new Date(4_005).toISOString()
    )
  })

  it("rolls back a failed atomic probe reservation", () => {
    const db = setup()
    db.prepare(
      `UPDATE connectors SET health = 'open', consecutive_failures = 3,
       next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = 'mail'`
    ).run(new Date(5_000).toISOString())
    db.exec(`CREATE TRIGGER fail_probe_reservation
      BEFORE UPDATE OF probe_started_at ON connectors
      BEGIN SELECT RAISE(ABORT, 'probe reservation failed'); END;`)

    expect(() => beginConnectorRead(db, "mail", 5_000)).toThrow(
      "probe reservation failed"
    )
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
    db.prepare("DROP TRIGGER fail_probe_reservation").run()
    expect(beginConnectorRead(db, "mail", 5_000).probe).toBe(true)
  })

  it("does not let an expired probe close or release its replacement lease", () => {
    const db = setup()
    db.prepare(
      `UPDATE connectors SET health = 'open', consecutive_failures = 3,
       next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = 'mail'`
    ).run(new Date(5_000).toISOString())
    const first = beginConnectorRead(db, "mail", 5_000)
    const second = beginConnectorRead(db, "mail", 65_001)
    expect(second.probeLeaseId).not.toBe(first.probeLeaseId)

    recordConnectorReadSuccess(db, "mail", first)
    recordConnectorReadFailure(db, "mail", "timeout", first, 65_001)
    releaseConnectorProbe(db, "mail", first)
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
    expect(beginConnectorRead(db, "mail", 65_002).allowed).toBe(false)

    recordConnectorReadSuccess(db, "mail", second)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "healthy",
      consecutiveFailures: 0,
    })
  })

  it("disables auth failures without counting them as retryable failures", () => {
    const db = setup()
    disableConnectorAfterAuthFailure(db, "mail")
    expect(
      db.prepare("SELECT enabled FROM connectors WHERE name = 'mail'").get()?.[
        "enabled"
      ]
    ).toBe(0)
    expect(getConnectorHealth(db)[0]).toMatchObject({
      health: "open",
      consecutiveFailures: 0,
      lastError: "auth_failed",
    })
    expect(beginConnectorRead(db, "mail", 1_000)).toMatchObject({
      allowed: false,
      reason: "connector_disabled",
    })
  })

  it("reports a connector that stopped for good once, and never a failure that heals", () => {
    const db = setup()
    const stopped = vi.fn()
    onConnectorStopped(db, stopped)
    for (const at of [1_000, 100_000, 200_000, 300_000])
      recordConnectorReadFailure(
        db,
        "mail",
        "unavailable",
        beginConnectorRead(db, "mail", at),
        at,
        () => 0
      )
    markConnectorSessionUnavailable(db, "mail")
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
    expect(stopped).not.toHaveBeenCalled()
    disableConnectorAfterAuthFailure(db, "mail")
    disableConnectorAfterAuthFailure(db, "mail")
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  it("refuses missing connectors and permits healthy non-probe reads", () => {
    const db = setup()
    expect(beginConnectorRead(db, "missing", 1_000)).toMatchObject({
      allowed: false,
      reason: "connector_disabled",
    })
    const attempt = beginConnectorRead(db, "mail", 1_000)
    expect(attempt).toMatchObject({ allowed: true, probe: false })
    recordConnectorReadSuccess(db, "mail", attempt)
    recordConnectorReadSuccess(db, "missing", attempt)
    recordConnectorReadFailure(db, "missing", "timeout", attempt, 1_000)
    expect(getConnectorHealth(db)[0]?.health).toBe("healthy")
  })

  it("requires a due GET and a free lease for open breaker probes", () => {
    const db = setup()
    db.prepare(
      `UPDATE connectors SET health = 'open', consecutive_failures = 3,
       next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = 'mail'`
    ).run(new Date(1_000).toISOString())
    expect(beginConnectorRead(db, "mail", 1_000, "POST")).toMatchObject({
      allowed: false,
      reason: "connector_open",
    })
    const dueProbe = beginConnectorRead(db, "mail", 1_000)
    expect(dueProbe.probe).toBe(true)
    expect(beginConnectorRead(db, "mail", 1_001).allowed).toBe(false)
    recordConnectorReadSuccess(db, "mail", {
      ...dueProbe,
      probeLeaseId: "wrong-lease",
    })
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
    recordConnectorReadSuccess(db, "mail", {
      ...dueProbe,
      generation: dueProbe.generation + 1,
    })
    recordConnectorReadSuccess(db, "mail", {
      ...dueProbe,
      probeLeaseId: undefined,
    })
    releaseConnectorProbe(db, "mail", {
      ...dueProbe,
      probeLeaseId: undefined,
    })
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
  })

  it("ignores failures from stale, unleased, or wrong-mode attempts", () => {
    const db = setup()
    const normalAttempt = beginConnectorRead(db, "mail", 1_000)
    recordConnectorReadFailure(
      db,
      "mail",
      "timeout",
      { ...normalAttempt, probe: true },
      1_000
    )
    expect(getConnectorHealth(db)[0]?.health).toBe("healthy")

    db.prepare(
      `UPDATE connectors SET health = 'open', consecutive_failures = 3,
       next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = 'mail'`
    ).run(new Date(2_000).toISOString())
    const probe = beginConnectorRead(db, "mail", 2_000)
    recordConnectorReadFailure(
      db,
      "mail",
      "timeout",
      { ...probe, probe: false },
      2_001
    )
    recordConnectorReadFailure(
      db,
      "mail",
      "timeout",
      { ...probe, probeLeaseId: "wrong-lease" },
      2_001
    )
    recordConnectorReadFailure(
      db,
      "mail",
      "timeout",
      { ...probe, generation: probe.generation + 1 },
      2_001
    )
    expect(getConnectorHealth(db)[0]?.health).toBe("open")
  })
})
