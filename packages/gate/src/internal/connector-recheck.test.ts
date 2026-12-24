import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { checkConnector } from "./connector-connect"
import type { ProbeOutcome } from "./connector-connect"
import { beginConnectorRead, getConnectorHealth } from "./connector-health"
import { recheckOpenConnector } from "./connector-recheck"
import { propose } from "./intents"
import { auditRows, MAIL_OPS, manifest, sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const NOW = Date.parse("2026-11-02T09:00:00.000Z")

let s: Setup
let id: string
beforeEach(() => {
  s = setup([manifest("gmail", MAIL_OPS), manifest("proton-mail", MAIL_OPS)])
  const proposed = propose(s.db, s.policy, {
    intent: { ...sample("email.send"), connector: "gmail" },
    origin: "reactive",
  })
  if (!proposed.ok) throw new Error("the sample intent was refused")
  id = proposed.intentId
})
afterEach(() => s.cleanup())

/** Opens a connector's breaker, its next read `dueInMs` from now. */
function open(db: DatabaseSync, name: string, dueInMs = -1): void {
  db.prepare(
    "UPDATE connectors SET health = 'open', consecutive_failures = 3, last_error = 'unavailable', next_attempt_at = ? WHERE name = ?"
  ).run(new Date(NOW + dueInMs).toISOString(), name)
}

function recheck(
  probe: () => Promise<ProbeOutcome>,
  waitMs?: number
): Promise<void> {
  return recheckOpenConnector(
    {
      db: s.db,
      probes: { gmail: probe },
      now: () => NOW,
      ...(waitMs === undefined ? {} : { waitMs }),
    },
    id
  )
}

const gmail = () => getConnectorHealth(s.db, NOW)[0]

describe("the read before a write the owner approved", () => {
  it("closes a breaker that is due, once, and audits a hash of what it saw", async () => {
    open(s.db, "gmail")
    open(s.db, "proton-mail")
    const probe = vi.fn(() => Promise.resolve<ProbeOutcome>("ok"))
    await recheck(probe)
    expect(gmail()).toEqual({
      name: "gmail",
      health: "healthy",
      consecutiveFailures: 0,
    })
    // Only the connector this write goes to.
    expect(getConnectorHealth(s.db, NOW)[1]).toMatchObject({
      name: "proton-mail",
      health: "open",
    })
    await recheck(probe)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(auditRows(s.db).at(-1)).toMatchObject({
      actor: "system",
      action: "connector.rechecked",
      target: "gmail",
    })
  })

  it("leaves it open with a longer wait when the read fails, and does not try twice", async () => {
    open(s.db, "gmail")
    const probe = vi.fn(() => Promise.reject(new Error("still offline")))
    await recheck(probe)
    await recheck(probe)
    expect(probe).toHaveBeenCalledTimes(1)
    const health = gmail()
    expect(health).toMatchObject({
      health: "open",
      consecutiveFailures: 4,
      lastError: "unavailable",
    })
    expect(Date.parse(health?.nextAttemptAt ?? "")).toBeGreaterThanOrEqual(
      NOW + 30_000
    )
  })

  it("turns the connector off when the read is refused for its credential", async () => {
    open(s.db, "gmail")
    await recheck(() => Promise.resolve("auth_failed"))
    expect(gmail()).toMatchObject({ health: "open", lastError: "auth_failed" })
    expect(
      s.db.prepare("SELECT enabled FROM connectors WHERE name = 'gmail'").get()
    ).toEqual({ enabled: 0 })
  })

  it.each<ProbeOutcome>(["auth_failed", "session_unavailable"])(
    "ignores a late %s from before the owner connected again",
    async (late) => {
      open(s.db, "gmail")
      let answer: (outcome: ProbeOutcome) => void = () => undefined
      await recheck(
        () =>
          new Promise<ProbeOutcome>((resolve) => {
            answer = resolve
          }),
        5
      )
      await checkConnector(
        s.db,
        "gmail",
        { gmail: () => Promise.resolve("ok") },
        () => NOW,
        undefined
      )
      const repaired = gmail()
      expect(repaired?.health).toBe("healthy")

      answer(late)
      await vi.waitFor(() =>
        expect(auditRows(s.db).at(-1)?.action).toBe("connector.rechecked")
      )
      expect(gmail()).toEqual(repaired)
      expect(
        s.db
          .prepare("SELECT enabled FROM connectors WHERE name = 'gmail'")
          .get()
      ).toEqual({ enabled: 1 })
    }
  )

  it.each<[string, () => void]>([
    ["is not open", () => undefined],
    ["is still waiting after a failure", () => open(s.db, "gmail", 1)],
    [
      "is off",
      () => {
        open(s.db, "gmail")
        s.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'gmail'")
      },
    ],
    [
      "is being read by a sync",
      () => {
        open(s.db, "gmail")
        expect(beginConnectorRead(s.db, "gmail", NOW).probe).toBe(true)
      },
    ],
    [
      "is not the one stored with the write",
      () => {
        open(s.db, "gmail")
        s.db
          .prepare("UPDATE intents SET payload_json = 'not json' WHERE id = ?")
          .run(id)
      },
    ],
  ])("reads nothing when the connector %s", async (_state, arrange) => {
    arrange()
    const before = gmail()
    const probe = vi.fn(() => Promise.resolve<ProbeOutcome>("ok"))
    await recheck(probe)
    expect(probe).not.toHaveBeenCalled()
    expect(gmail()).toEqual(before)
  })

  it("stops waiting for a slow read, keeps its place, and records it when it comes", async () => {
    open(s.db, "gmail")
    let answer: (outcome: ProbeOutcome) => void = () => undefined
    const slow = vi.fn(
      () =>
        new Promise<ProbeOutcome>((resolve) => {
          answer = resolve
        })
    )
    await recheck(slow, 5)
    expect(gmail()?.health).toBe("open")
    // The slow read still holds the one place, so nobody starts a second.
    await recheck(slow, 5)
    expect(slow).toHaveBeenCalledTimes(1)
    answer("ok")
    await vi.waitFor(() => expect(gmail()?.health).toBe("healthy"))
  })
})
