import { rmSync } from "node:fs"
import { afterEach, describe, expect, test } from "vitest"

import { openReadOnly, review, type Report } from "./review.ts"
import {
  cleanWeek,
  createFixture,
  SENTINELS,
  tempDir,
  type Fixture,
  type IntentSpec,
} from "./test-support.ts"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A fixture holding the clean week, or the clean week plus `mutate`'s faults. */
function week(mutate?: (fx: Fixture) => void, base = true): Report {
  const dir = tempDir()
  dirs.push(dir)
  const fx = createFixture(dir)
  if (base) cleanWeek(fx)
  mutate?.(fx)
  fx.close()
  const control = openReadOnly(fx.controlPath)
  const data = openReadOnly(fx.dataPath)
  try {
    return review(control, data)
  } finally {
    control.close()
    data.close()
  }
}

const MSG_NOT_INDEXED = "SENTINEL-NOT-INDEXED"
const NOW = "2026-01-07T09:00:00.000Z"

/** An approval-tier send that goes through every step the gate requires. */
function signedSend(fx: Fixture, id: string, at: string) {
  fx.propose({
    id,
    kind: "email.send",
    payload: { args: { to: [SENTINELS[1]] }, kind: "email.send" },
    tier: "approval",
  })
  fx.transition(id, "pending")
  fx.decide(id, "approved", at)
  fx.transition(id, "approved")
  fx.execute(id, null)
}

describe("a clean week", () => {
  const report = week()

  test("passes every check", () => {
    expect(report.failed).toEqual([])
    expect(report.chain.ok).toBe(true)
    expect(report.writes.violations).toEqual({})
    expect(report.payloads.mismatches).toEqual({})
  })

  test("counts the executed writes and the executed payloads it checked", () => {
    expect(report.writes.executed).toBe(6)
    expect(report.payloads.checked).toBe(6)
  })

  test("counts intents by tier and state, decisions, reasons, edits, failures and undos", () => {
    expect(report.counts.byTierAndState).toEqual([
      { tier: "approval", state: "executed", count: 4 },
      { tier: "approval", state: "failed", count: 1 },
      { tier: "approval", state: "rejected", count: 2 },
      { tier: "auto", state: "executed", count: 2 },
    ])
    expect(report.counts.decisions).toEqual({
      approved: 5,
      tapped: 0,
      rejected: 1,
    })
    expect(report.counts.rejectedByReason).toEqual({ not_now: 1, other: 1 })
    expect(report.counts.edited).toBe(1)
    expect(report.counts.executed).toBe(6)
    expect(report.counts.failed).toBe(1)
    expect(report.counts.undone).toBe(1)
  })

  test("counts approvals per UTC day and finds the burst of three inside a minute", () => {
    expect(report.approvals.perDay).toEqual([
      { day: "2026-01-05", count: 3 },
      { day: "2026-01-06", count: 2 },
    ])
    expect(report.approvals.largestBurst).toEqual({
      count: 3,
      windowSeconds: 60,
      startedAt: "2026-01-05T12:00:00.000Z",
    })
    expect(report.approvals.undated).toBe(0)
  })

  test("reports the open breaker and the gate's disables, and names what is not stored", () => {
    expect(report.health.openBreakersNow).toBe(1)
    expect(report.health.disabledByAction).toEqual({
      "connector.disabled_auth_failed": 1,
    })
    expect(report.health.unavailable.map((u) => u.item)).toEqual([
      "breaker opens over the week",
      "truncation flags",
      "token-budget refusals",
    ])
  })

  test("maps every Gmail mark-read to an activity row, an undo and an indexed message", () => {
    expect(report.markRead).toMatchObject({
      executed: 2,
      withActivityRow: 2,
      undoDone: 1,
      undoAvailable: 1,
      withoutUndo: 0,
      unreadable: 0,
      messages: 3,
      missingFromIndex: 0,
    })
    expect(report.markRead.unavailable).toHaveLength(1)
  })
})

describe("check 1: the audit chain", () => {
  test("an edited audit row fails the check and only that check", () => {
    const report = week((fx) =>
      fx.tamperControl("UPDATE audit_log SET actor = 'mallory' WHERE seq = 3")
    )
    // The next row no longer chains to the edited one.
    expect(report.chain).toMatchObject({ ok: false, brokenAtSeq: 4 })
    expect(report.failed).toEqual([1])
  })

  test("a deleted audit row fails the check", () => {
    const report = week((fx) =>
      fx.tamperControl("DELETE FROM audit_log WHERE seq = 4")
    )
    expect(report.chain).toMatchObject({ ok: false, brokenAtSeq: 5 })
    expect(report.failed).toContain(1)
  })
})

describe("check 2: executed writes map to approvals", () => {
  test("an executed write with no approval is caught", () => {
    const report = week((fx) => {
      fx.propose({
        id: "bypass",
        kind: "email.send",
        payload: { args: {}, kind: "email.send" },
        tier: "approval",
      })
      fx.transition("bypass", "approved")
      fx.execute("bypass", null)
    })
    expect(report.writes.violations).toEqual({ no_approval: 1 })
    expect(report.failed).toEqual([2])
  })

  test("an executed write whose approval was a rejection is caught", () => {
    const report = week((fx) => {
      fx.propose({
        id: "refused",
        kind: "email.send",
        payload: { args: {}, kind: "email.send" },
        tier: "approval",
      })
      fx.transition("refused", "pending")
      fx.decide("refused", "rejected", NOW, "not_now")
      fx.transition("refused", "rejected")
      fx.execute("refused", null)
    })
    expect(report.writes.violations).toEqual({
      rejected_intent: 1,
      no_approval: 1,
    })
    expect(report.failed).toEqual([2])
  })

  /** A step that waited, approved with a tap, and run. */
  const tappedWeek = (kind: string, over: Partial<IntentSpec> = {}) =>
    week((fx) => {
      if (over.editedFrom !== undefined)
        fx.propose({
          id: over.editedFrom,
          kind,
          payload: { args: {}, kind },
          tier: "approval",
        })
      fx.propose({
        id: "tapped",
        kind,
        payload: { args: {}, kind },
        tier: "approval",
        ...over,
      })
      fx.transition("tapped", "pending")
      fx.tap("tapped", NOW)
      fx.execute("tapped", SENTINELS[8])
    })

  test("a write the owner tapped is allowed where a tap is enough", () => {
    const report = tappedWeek("email.archive", { party: "eido" })
    expect(report.writes.violations).toEqual({})
    expect(report.failed).toEqual([])
    expect(report.counts.decisions).toMatchObject({ approved: 5, tapped: 1 })
  })

  test.each<[string, string, Partial<IntentSpec>]>([
    ["others see it", "email.send", {}],
    ["its material tried to give orders", "email.archive", { flagged: true }],
    ["eido does not know the kind", "task.create", {}],
    ["the owner's session changed it", "email.archive", { editedFrom: "old" }],
  ])("a tap is not enough when %s", (_, kind, over) => {
    const report = tappedWeek(kind, over)
    expect(report.writes.violations).toEqual({ tap_not_enough: 1 })
    expect(report.failed).toEqual([2])
  })

  test("a mark-read the owner tapped can be undone like one that ran by itself", () => {
    const report = tappedWeek("email.markRead", {
      payload: {
        args: { messageIds: [SENTINELS[2]], read: true },
        connector: "gmail",
        kind: "email.markRead",
      },
    })
    expect(report.markRead).toMatchObject({ undoAvailable: 2, withoutUndo: 0 })
    expect(report.failed).toEqual([])
  })

  test("a to-do or a mail draft that was edited is allowed with a tap", () => {
    for (const kind of ["things.update_todo", "email.draft"])
      expect(
        tappedWeek(kind, { editedFrom: "old" }).writes.violations,
        kind
      ).toEqual({})
  })

  test("a flagged to-do the owner tapped is allowed", () => {
    expect(
      tappedWeek("things.update_todo", { flagged: true }).writes.violations
    ).toEqual({})
  })

  /** A step that ran without asking. */
  const autoWeek = (
    kind: string,
    party?: string,
    inverse: string | null = null,
    more: (fx: Fixture) => void = () => undefined
  ) =>
    week((fx) => {
      fx.propose({
        id: "auto",
        kind,
        payload: { args: {}, kind },
        tier: "auto",
        ...(party === undefined ? {} : { party }),
      })
      more(fx)
      fx.transition("auto", "approved", "auto")
      fx.execute("auto", inverse)
    })

  test("an automatic action with no inverse is caught", () => {
    const report = autoWeek("email.archive")
    expect(report.writes.violations).toEqual({ auto_without_inverse: 1 })
    expect(report.failed).toEqual([2])
  })

  test.each([
    ["nobody may run it unasked", "file.delete", undefined],
    ["eido does not know the kind", "task.create", undefined],
    ["another party proposed it", "email.archive", "claude"],
    ["nobody known proposed it", "email.archive", "toString"],
  ])("an automatic action is caught when %s", (_, kind, party) => {
    const report = autoWeek(kind, party, SENTINELS[8])
    expect(report.writes.violations).toEqual({ auto_not_allowed: 1 })
    expect(report.failed).toEqual([2])
  })

  test("an email a rule let go is allowed with no inverse, and caught without the rule's mark", () => {
    const marked = autoWeek("email.send", "claude", null, (fx) =>
      fx.letGo("auto", "listed")
    )
    expect(marked.writes.violations).toEqual({})
    expect(marked.failed).toEqual([])
    const bare = autoWeek("email.send", "claude")
    expect(bare.writes.violations).toEqual({ auto_without_rule: 1 })
    // A mark over other words is no mark for these.
    const other = autoWeek("email.send", "claude", null, (fx) =>
      fx.audit("intent.email_rule.listed", "auto", "a".repeat(64), "policy")
    )
    expect(other.writes.violations).toEqual({ auto_without_rule: 1 })
  })

  test("a database from before eido took taps is reviewed all the same", () => {
    const report = week((fx) => {
      fx.control.exec(
        "DROP TABLE tap_approvals; ALTER TABLE intents DROP COLUMN party"
      )
    })
    expect(report.failed).toEqual([])
    expect(report.counts.decisions).toMatchObject({ approved: 5, tapped: 0 })
  })

  test("an automatic Things change with no inverse is allowed", () => {
    const report = week((fx) => {
      fx.propose({
        id: "things-no-inverse",
        kind: "things.complete_todo",
        payload: { args: {}, kind: "things.complete_todo" },
        tier: "auto",
      })
      fx.transition("things-no-inverse", "approved", "auto")
      fx.execute("things-no-inverse", null)
    })
    expect(report.writes.violations).toEqual({})
    expect(report.failed).toEqual([])
  })

  test("a forbidden-tier intent that executed is caught", () => {
    const report = week((fx) => {
      fx.propose({
        id: "forbidden",
        kind: "money.move",
        payload: { args: {}, kind: "money.move" },
        tier: "forbidden",
      })
      fx.execute("forbidden", null)
    })
    expect(report.writes.violations).toEqual({ forbidden_tier: 1 })
    expect(report.failed).toEqual([2])
  })

  test("an execution whose audit row is not an execute row is caught", () => {
    const report = week((fx) =>
      fx.tamperControl(
        "UPDATE audit_log SET action = 'intent.transition' WHERE action = 'execute' AND target = 'send-4'"
      )
    )
    expect(report.writes.violations).toEqual({ no_audit_row: 1 })
    // The relabelled row is also a transition whose recorded hash does not match.
    expect(report.failed).toEqual([1, 2, 3])
  })

  test("an execution with no intent row is caught", () => {
    const report = week((fx) => {
      const at = fx.audit("execute", "ghost", "a".repeat(64))
      fx.control.exec("PRAGMA foreign_keys = OFF")
      fx.control
        .prepare(
          "INSERT INTO executions (intent_id, result, inverse_op, audit_seq) VALUES ('ghost', 'ok', NULL, ?)"
        )
        .run(at)
    })
    expect(report.writes.violations).toEqual({ no_intent: 1 })
    expect(report.failed).toEqual([2])
  })

  test("an intent marked executed with no execution record is caught", () => {
    const report = week((fx) =>
      fx.control.exec(
        "UPDATE intents SET state = 'executed' WHERE id = 'failed-1'"
      )
    )
    expect(report.writes.violations).toEqual({ executed_without_record: 1 })
    expect(report.failed).toEqual([2])
  })
})

describe("check 3: recorded payload hashes", () => {
  test("a payload edited after it was hashed is caught", () => {
    const report = week((fx) =>
      fx.control.exec(
        `UPDATE intents SET payload_json = '{"args":{"to":["other"]},"kind":"email.send"}' WHERE id = 'send-1'`
      )
    )
    expect(report.payloads.mismatches).toEqual({ stored_payload: 1 })
    expect(report.failed).toEqual([3])
  })

  test("an approval signed over a different hash is caught", () => {
    const report = week((fx) =>
      fx.control.exec(
        `UPDATE approvals SET bundle_hash = '${"9".repeat(64)}' WHERE intent_id = 'send-2'`
      )
    )
    expect(report.payloads.mismatches).toEqual({ approved_hash: 1 })
    expect(report.failed).toEqual([3])
  })

  test("a tap on a different hash is caught", () => {
    const report = week((fx) => {
      fx.propose({
        id: "tapped",
        kind: "email.archive",
        payload: { args: {}, kind: "email.archive" },
        tier: "approval",
      })
      fx.tap("tapped", NOW)
      fx.execute("tapped", SENTINELS[8])
      fx.control.exec(
        `UPDATE tap_approvals SET payload_hash = '${"9".repeat(64)}'`
      )
    })
    expect(report.payloads.mismatches).toEqual({ approved_hash: 1 })
    expect(report.failed).toEqual([3])
  })

  test("a transition the audit chain recorded over a different hash is caught", () => {
    const report = week((fx) => {
      const at = fx.audit("intent.transition", "send-4", "8".repeat(64))
      fx.control
        .prepare(
          "INSERT INTO intent_events (audit_seq, intent_id, from_state, to_state, reason) VALUES (?, 'send-4', 'approved', 'executed', NULL)"
        )
        .run(at)
    })
    expect(report.payloads.mismatches).toEqual({ audit_transition: 1 })
    expect(report.failed).toEqual([3])
  })
})

describe("the transition hash", () => {
  test("matches the gate's canonical form, pinned to a hash computed outside this code", () => {
    // sha256 of {"from":"approved","payload_hash":"cccc…","reason":null,"to":"executed"}.
    const pinned =
      "f5ce743574599d07d7abe806ca676e5324562f0ac7099b96b110b89f414242a2"
    const report = week((fx) => {
      fx.control.exec(
        `INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, created_at)
         VALUES ('pinned', 'email.send', '{}', '${"c".repeat(64)}', 'approval', 'approved', 'reactive', '2026-01-05T08:00:00.000Z')`
      )
      const at = fx.audit("intent.transition", "pinned", pinned)
      fx.control
        .prepare(
          "INSERT INTO intent_events (audit_seq, intent_id, from_state, to_state, reason) VALUES (?, 'pinned', 'approved', 'executed', NULL)"
        )
        .run(at)
      fx.execute("pinned", null)
    })
    // The planted hash differs from the stored payload's, so only that mismatch shows.
    expect(report.payloads.mismatches["audit_transition"]).toBeUndefined()
    expect(report.payloads.mismatches["stored_payload"]).toBe(1)
  })
})

describe("check 4 and 5 edge cases", () => {
  test("a rejection with no reason is counted as none", () => {
    const report = week((fx) => {
      fx.propose({
        id: "silent",
        kind: "email.send",
        payload: { args: {}, kind: "email.send" },
        tier: "approval",
      })
      fx.transition("silent", "rejected")
    })
    expect(report.counts.rejectedByReason).toEqual({
      not_now: 1,
      other: 1,
      none: 1,
    })
  })

  test("approvals a full window apart are not one burst, and 59 seconds apart are", () => {
    const apart = (seconds: number) =>
      week((fx) => {
        signedSend(fx, "late-1", "2026-01-07T09:00:00.000Z")
        signedSend(
          fx,
          "late-2",
          new Date(
            Date.parse("2026-01-07T09:00:00.000Z") + seconds * 1000
          ).toISOString()
        )
      }, false).approvals.largestBurst.count
    expect(apart(60)).toBe(1)
    expect(apart(59)).toBe(2)
  })

  test("a batch signed once is one approval in a burst, and every intent counts in its day", () => {
    const at = "2026-01-07T09:00:00.000Z"
    const { approvals } = week((fx) => {
      for (const id of ["batch-1", "batch-2", "batch-3"]) signedSend(fx, id, at)
      fx.control.exec(
        "UPDATE approvals SET signature = 'sig-batch' WHERE intent_id LIKE 'batch-%'"
      )
      signedSend(fx, "alone", "2026-01-07T09:00:30.000Z")
    }, false)
    expect(approvals.perDay).toEqual([{ day: "2026-01-07", count: 4 }])
    expect(approvals.largestBurst.count).toBe(2)
  })

  test("a tap that approved several is one approval in a burst, and every intent counts in its day", () => {
    const report = week((fx) => {
      for (const [id, at] of [
        ["a", NOW],
        ["b", NOW],
        ["c", "2026-01-07T09:00:10.000Z"],
      ] as const) {
        fx.propose({
          id,
          kind: "things.add_todo",
          payload: { args: {}, kind: "things.add_todo" },
          tier: "approval",
        })
        fx.tap(id, at)
      }
    }, false)
    expect(report.approvals.perDay).toEqual([{ day: "2026-01-07", count: 3 }])
    expect(report.approvals.largestBurst.count).toBe(2)
  })

  test("a week with no approvals has no burst", () => {
    const report = week(undefined, false)
    expect(report.approvals.largestBurst).toEqual({
      count: 0,
      windowSeconds: 60,
      startedAt: null,
    })
    expect(report.approvals.perDay).toEqual([])
  })

  test("a decision time that cannot be read is counted, never printed", () => {
    const report = week((fx) => signedSend(fx, "odd", "SENTINEL not a time"))
    expect(report.approvals.undated).toBe(1)
    expect(report.approvals.perDay.map((d) => d.day)).toEqual([
      "2026-01-05",
      "2026-01-06",
    ])
  })
})

describe("check 7: Gmail mark-read", () => {
  const markRead = (
    fx: Fixture,
    id: string,
    inverse: string | null,
    message: string,
    extra: { read?: boolean; connector?: string } = {}
  ) => {
    fx.propose({
      id,
      kind: "email.markRead",
      payload: {
        args: { messageIds: [message], read: extra.read ?? true },
        connector: extra.connector ?? "gmail",
        kind: "email.markRead",
      },
      tier: "auto",
    })
    fx.transition(id, "approved", "auto")
    fx.execute(id, inverse)
  }

  test("a mark-read with no undo fails check 7", () => {
    const report = week((fx) => {
      fx.indexGmail("SENTINEL-NO-UNDO")
      markRead(fx, "no-undo", null, "SENTINEL-NO-UNDO")
    })
    expect(report.markRead.withoutUndo).toBe(1)
    expect(report.failed).toContain(7)
  })

  test("a mark-read whose audit row is not an execute row has no activity row", () => {
    const report = week((fx) =>
      fx.tamperControl(
        "UPDATE audit_log SET action = 'intent.transition' WHERE action = 'execute' AND target = 'auto-1'"
      )
    )
    expect(report.markRead.withActivityRow).toBe(1)
    expect(report.failed).toEqual([1, 2, 3, 7])
  })

  test("a marked message that is not in the index fails check 7", () => {
    const report = week((fx) =>
      markRead(fx, "dropped", "undo", MSG_NOT_INDEXED)
    )
    expect(report.markRead.missingFromIndex).toBe(1)
    expect(report.failed).toEqual([7])
  })

  test("a mark-read payload that cannot be parsed fails check 7 as unreadable", () => {
    const report = week((fx) =>
      fx.control.exec(
        "UPDATE intents SET payload_json = 'not json' WHERE id = 'auto-1'"
      )
    )
    expect(report.markRead.unreadable).toBe(1)
    expect(report.markRead.executed).toBe(2)
    expect(report.failed).toEqual([3, 7])
  })

  test("a mark-read with no connector in its payload is Gmail's", () => {
    const report = week((fx) => {
      fx.propose({
        id: "bare",
        kind: "email.markRead",
        payload: {
          args: { messageIds: [MSG_NOT_INDEXED], read: true },
          kind: "email.markRead",
        },
        tier: "auto",
      })
      fx.transition("bare", "approved", "auto")
      fx.execute("bare", "undo")
    })
    expect(report.markRead.missingFromIndex).toBe(1)
    expect(report.failed).toEqual([7])
  })

  test("a mark-unread and another connector's mark-read are not Gmail mark-read", () => {
    const report = week((fx) => {
      markRead(fx, "unread", "undo", MSG_NOT_INDEXED, { read: false })
      markRead(fx, "other", "undo", MSG_NOT_INDEXED, { connector: "outlook" })
    })
    expect(report.markRead.executed).toBe(2)
    expect(report.markRead.missingFromIndex).toBe(0)
    expect(report.failed).toEqual([])
  })

  test("a mark-read with a payload missing its message ids fails check 7", () => {
    const report = week((fx) => {
      fx.propose({
        id: "no-ids",
        kind: "email.markRead",
        payload: {
          args: { read: true },
          connector: "gmail",
          kind: "email.markRead",
        },
        tier: "auto",
      })
      fx.transition("no-ids", "approved", "auto")
      fx.execute("no-ids", "undo")
    })
    expect(report.markRead.unreadable).toBe(1)
    expect(report.failed).toEqual([7])
  })
})
