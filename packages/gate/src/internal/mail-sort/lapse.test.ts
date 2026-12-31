import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resendApproved } from "../altered-approval"
import {
  expireAllLapsed,
  lapsedIntent,
  renewIntent,
  unfinished,
} from "../intents"
import { lapsedIntents } from "../phone/lapsed"
import { startLapseSweep } from "../lapse-sweep"
import { lost, snapshot } from "./fake-mailbox.test-support"
import {
  approved,
  intentState,
  onlyLook,
  proposed,
  SENDER,
  settled,
  statusOf,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"

// Lifetimes (#1476) and a batch that runs for longer than a day. An approval lapses after a day only
// while nothing has begun; a clearing writes down that it began in `mail_sort_runs`.

const HOUR = 3_600_000
const DAY = 24 * HOUR

let w: World
const later = (ms: number) => {
  vi.setSystemTime(Date.now() + ms)
  w.now.at = new Date(w.now.at.getTime() + ms)
}
const connection = (on: boolean) =>
  w.db.exec(
    `UPDATE connectors SET enabled = ${on ? "1" : "0"} WHERE name='mail'`
  )

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  w = world(20, 5)
})
afterEach(() => {
  w.s.cleanup()
  vi.useRealTimers()
})

describe("a clearing that has begun", () => {
  it("goes on after its mailbox was away for longer than an approval lasts, and offers Undo", async () => {
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(20))
    let calls = 0
    w.box.at = (step) => {
      if (step !== "apply") return
      calls++
      // The mailbox goes away after the first chunk, and is back a day and an hour later.
      if (calls === 2) {
        later(25 * HOUR)
        // What the gate does every minute.
        expect(expireAllLapsed(w.db, Date.now())).toBe(0)
        lost()
      }
    }
    const gate = w.gate()
    expect(await gate.execute(id)).toMatchObject({
      ok: true,
      result: { done: 20, skipped: {} },
    })
    expect(calls).toBeGreaterThan(2)
    expect(w.box.changes.size).toBe(20)
    expect([...w.box.changes.values()].every((times) => times === 1)).toBe(true)
    expect(intentState(w, id)).toBe("executed")
    expect(statusOf(gate, id)).toMatchObject({ state: "done", endedBy: null })
    expect(gate.undoable(id)).toBe(true)
    const undo = gate.undo(id)
    if (!undo.ok) throw new Error(undo.code)
    await undo.done
    expect(snapshot(w.box)).toBe(before)
  })

  it("goes on in the next gate process when days passed between the two", async () => {
    const id = approved(w, twoGroups(20))
    let calls = 0
    const first = w.gate({
      wait: (_ms, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve())
        }),
    })
    w.box.at = (step) => {
      if (step === "apply" && ++calls === 2) lost()
    }
    void first.execute(id)
    await settled()
    await first.close()
    later(3 * DAY)
    const sweep = startLapseSweep({
      db: w.db,
      now: () => Date.now(),
      log: () => undefined,
    })
    await sweep.run()
    await sweep.stop()
    expect(unfinished(w.db)).toEqual([])
    expect(intentState(w, id)).toBe("approved")
    const next = w.gate()
    next.resume()
    expect(await next.execute(id)).toMatchObject({ result: { done: 20 } })
  })

  it("still ends when the owner's rules close it, however old it is or asked for again", async () => {
    // One that was put up again, so that asking for the same takes the place of what has not begun.
    const old = approved(w, twoGroups(20))
    const set = (sql: string) => w.db.prepare(sql).run(old)
    set(
      "UPDATE intents SET payload_json = replace(payload_json, 'News', 'Else') WHERE id = ?"
    )
    await w.gate().execute(old)
    const again = resendApproved(w.db, w.s.policy, old)
    if (!again.ok) throw new Error(again.code)
    w.approve(again.intentId)
    let calls = 0
    w.box.at = (step) => {
      if (step !== "apply" || ++calls !== 2) return
      proposed(w, twoGroups(20))
      later(25 * HOUR)
      onlyLook(w, `group:${SENDER.id}`)
    }
    const gate = w.gate()
    await gate.execute(again.intentId)
    expect(w.box.changes.size).toBe(5)
    expect(statusOf(gate, again.intentId)).toMatchObject({ endedBy: "rules" })
  })
})

describe("a clearing that has not begun", () => {
  it("lapses a day after the approval, touches nothing, and says so", async () => {
    const before = snapshot(w.box)
    const id = approved(w, twoGroups(20))
    connection(false)
    const gate = w.gate()
    expect(await gate.execute(id)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(unfinished(w.db)).toEqual([id])
    later(DAY)
    connection(true)
    expect(await gate.execute(id)).toEqual({
      ok: false,
      code: "lapsed_approval_old",
    })
    expect(snapshot(w.box)).toBe(before)
    expect(intentState(w, id)).toBe("failed")
    expect(lapsedIntent(w.db, id)?.reason).toBe("lapsed_approval_old")
    expect(statusOf(gate, id)).toMatchObject({
      state: "failed",
      done: 0,
      endedBy: "lapsed",
    })
    expect(gate.list()).toEqual([])
  })

  it("is let go by the minute sweep as well", () => {
    const id = approved(w, twoGroups(20))
    later(DAY)
    expect(expireAllLapsed(w.db, Date.now())).toBe(1)
    expect(intentState(w, id)).toBe("failed")
    expect(statusOf(w.gate(), id)).toMatchObject({ endedBy: "lapsed" })
  })

  it("waits two days for the owner's yes", () => {
    const id = proposed(w, twoGroups(20))
    later(2 * DAY - 1)
    expect(expireAllLapsed(w.db, Date.now())).toBe(0)
    later(1)
    expect(expireAllLapsed(w.db, Date.now())).toBe(1)
    expect(intentState(w, id)).toBe("rejected")
    expect(w.gate().list()).toEqual([])
  })

  it.each([
    ["before the owner said yes", 2 * DAY, false],
    ["after it", DAY, true],
  ])(
    "is not offered again when it lapsed %s: its list may be gone",
    (_when, ms, signed) => {
      const id = signed
        ? approved(w, twoGroups(20))
        : proposed(w, twoGroups(20))
      later(ms)
      expireAllLapsed(w.db, Date.now())
      expect(lapsedIntents(w.db, Date.now())).toMatchObject([
        { id, again: false },
      ])
      expect(renewIntent(w.db, w.s.policy, id, Date.now())).toEqual({
        ok: false,
        code: "invalid_payload",
      })
      // The inbox card makes a new one of what is there now.
      const fresh = proposed(w, twoGroups(20))
      w.approve(fresh)
      expect(intentState(w, fresh)).toBe("approved")
    }
  )
})
