import { DatabaseSync } from "node:sqlite"
import { BRIEF_ROUTINE, FIRST_ROUTINES } from "@eido/schemas"
import type { GateRoutine } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append, verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { intentStatus, lastReason, propose } from "../intents"
import { auditRows, sample } from "../test-fixtures"
import { routineOf } from "./record"
import {
  daily,
  monthly,
  rentNote,
  resultOf,
  routine,
  routineGate,
} from "./routine-gate.test-support"
import type { RoutineGate } from "./routine-gate.test-support"
import {
  routinesHash,
  RoutinesInvalid,
  RoutinesStale,
  routinesState,
  saveRoutines,
} from "./table"

const NOW = "2027-01-20T14:00:00.000Z"

let gate: RoutineGate
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(NOW) })
  gate = routineGate()
})
afterEach(() => {
  gate.cleanup()
  vi.useRealTimers()
})

const at = (iso: string) => vi.setSystemTime(Date.parse(iso))
const state = () => routinesState(gate.db)
const inForce = () => state().routines.map((held) => held.routine)
const sinceOf = (id: string) =>
  state().routines.find((held) => held.routine.id === id)?.since
const replacing = (routines: readonly GateRoutine[]) => ({
  routines,
  replaces: routinesHash(state().routines),
})
const paused = (own: GateRoutine): GateRoutine => ({ ...own, on: false })

/** What the routine proposed for this date, by its id. */
async function proposed(id: string, slot: string, step = 0): Promise<string> {
  const reply = await gate.propose(id, { slot, step })
  expect(reply.status).toBe(201)
  return resultOf(reply).id
}

describe("the routines in force", () => {
  it("are the morning brief alone until the owner saves some", () => {
    expect(state()).toEqual({
      verified: true,
      routines: [{ routine: BRIEF_ROUTINE, since: "2020-01-01T00:00:00.000Z" }],
    })
  })

  it("are what the owner saved, each from when it began to count", async () => {
    await gate.save([BRIEF_ROUTINE, rentNote()])
    expect(state()).toEqual({
      verified: true,
      routines: [
        { routine: BRIEF_ROUTINE, since: "2020-01-01T00:00:00.000Z" },
        { routine: rentNote(), since: NOW },
      ],
    })
    expect(auditRows(gate.db).at(-1)).toMatchObject({
      action: "routines.changed",
      target: "routines",
    })
  })

  it("may be none at all, which is not the same as never saved", async () => {
    await gate.save([])
    expect(state()).toEqual({ verified: true, routines: [] })
  })

  it("count from the change only when they are new, resumed or start differently", async () => {
    await gate.save([BRIEF_ROUTINE, rentNote()])
    at("2027-02-10T08:00:00.000Z")
    await gate.save([
      { ...BRIEF_ROUTINE, when: daily },
      rentNote({ name: "Rent", alert: true }),
    ])
    expect(sinceOf("rent-note")).toBe(NOW)
    expect(sinceOf("morning-brief")).toBe("2027-02-10T08:00:00.000Z")

    at("2027-02-11T08:00:00.000Z")
    await gate.save([paused(rentNote({ name: "Rent", alert: true }))])
    expect(sinceOf("rent-note")).toBe(NOW)
    at("2027-02-12T08:00:00.000Z")
    await gate.save([rentNote()])
    expect(sinceOf("rent-note")).toBe("2027-02-12T08:00:00.000Z")
  })

  it("count from the last change when the gate's own note of it is gone", async () => {
    await gate.save([{ ...BRIEF_ROUTINE, when: daily }])
    gate.db.exec("DELETE FROM routine_since")
    expect(sinceOf("morning-brief")).toBe(NOW)
  })
})

describe("saving the routines", () => {
  it("lasts over a restart, one row in the log for each change", async () => {
    await gate.save([BRIEF_ROUTINE, rentNote()])
    await gate.save([BRIEF_ROUTINE, paused(rentNote())])
    await gate.save([rentNote({ when: monthly(2) })])
    gate.stop()
    gate.start()
    expect(gate.denied()).toBe(undefined)
    expect(inForce()).toEqual([rentNote({ when: monthly(2) })])
    expect(
      auditRows(gate.db).filter((row) => row.action === "routines.changed")
    ).toHaveLength(3)
    expect(verifyChain(gate.db).ok).toBe(true)
  })

  it("refuses a list made from one that was replaced since", async () => {
    await gate.save([BRIEF_ROUTINE, rentNote()])
    const early = replacing([BRIEF_ROUTINE])
    await gate.save([rentNote()])
    await expect(saveRoutines(gate.db, early)).rejects.toThrow(RoutinesStale)
    expect(inForce()).toEqual([rentNote()])
  })

  it.each<[string, GateRoutine[], string]>([
    [
      "a blank eido does not know",
      [routine([{ do: "todo", title: "Pay {amount}" }])],
      "Note to the landlord: eido can’t fill in {amount}",
    ],
    [
      "text the owner would not see",
      [routine([{ do: "todo", title: "Pay\u200B" }])],
      "Note to the landlord: the title holds a tab, a control character or an invisible one; use plain text",
    ],
    ["two of one id", [rentNote(), rentNote()], "two routines have one id"],
  ])("refuses %s", async (_what, routines, problem) => {
    await expect(gate.save(routines)).rejects.toThrow(
      new RoutinesInvalid(problem)
    )
    expect(inForce()).toEqual([BRIEF_ROUTINE])
  })
})

describe("invariant: a list changed behind the gate counts for nothing", () => {
  const evil = {
    routines: [rentNote({ name: "Planted", id: "planted" })],
    replaces: "0".repeat(64),
  }
  const FIRST = { verified: false, routines: FIRST_ROUTINES }
  const now = () => ({ verified: state().verified, routines: inForce() })
  const rewrite = (db: DatabaseSync) =>
    db
      .prepare(
        "UPDATE control_narrowed SET payload_json = ?, payload_hash = ? WHERE target = 'routines'"
      )
      .run(canonicalize(evil), payloadHash(evil))
  beforeEach(async () => {
    await gate.save([rentNote()])
  })

  it.each<[string, () => void]>([
    ["a rewritten list with a matching hash", () => rewrite(gate.db)],
    ["a deleted one", () => gate.db.exec("DELETE FROM control_narrowed")],
    [
      "a planted one with its own row in the log",
      () => {
        const { seq } = append(gate.db, {
          actor: "owner",
          action: "routines.changed",
          target: "routines",
          detailHash: payloadHash({
            settingsHash: payloadHash(evil),
            baseApprovalId: null,
          }),
        })
        rewrite(gate.db)
        gate.db.prepare("UPDATE control_narrowed SET audit_seq = ?").run(seq)
      },
    ],
  ])("%s", async (_what, change) => {
    change()
    expect(now()).toEqual(FIRST)
    // The protected record no longer matches, so nothing is stored over it either.
    await expect(gate.save([])).rejects.toThrow()
  })

  it("the same without the protected record, as in a development gate", async () => {
    gate.stop()
    const db = new DatabaseSync(gate.dbPath)
    try {
      expect(routinesState(db).verified).toBe(true)
      rewrite(db)
      expect(routinesState(db)).toMatchObject({ verified: false })
      // The owner starts from the first routines again.
      await saveRoutines(db, {
        routines: [rentNote()],
        replaces: routinesHash(routinesState(db).routines),
      })
      expect(routinesState(db)).toMatchObject({
        verified: true,
        routines: [{ routine: rentNote() }],
      })
    } finally {
      db.close()
      gate.start()
    }
  })
})

describe("what waits when a routine changes", () => {
  beforeEach(async () => {
    await gate.save([rentNote()])
    at("2027-02-01T15:00:00.000Z")
  })

  it("stays while its routine is paused, or changed in anything but its steps", async () => {
    const id = await proposed("rent-note", "2027-02-01")
    await gate.save([paused(rentNote())])
    expect(intentStatus(gate.db, id)?.state).toBe("pending")
    await gate.save([rentNote({ when: monthly(2), alert: true })])
    expect(intentStatus(gate.db, id)?.state).toBe("pending")
  })

  it("goes when its routine is deleted", async () => {
    const id = await proposed("rent-note", "2027-02-01")
    await gate.save([])
    expect(intentStatus(gate.db, id)?.state).toBe("rejected")
    expect(lastReason(gate.db, id)).toBe("routine_changed")
  })

  it("goes when its steps change, and nothing else goes with it", async () => {
    const id = await proposed("rent-note", "2027-02-01")
    const other = propose(gate.db, gate.policy, {
      intent: sample("things.complete_todo"),
      origin: "proactive",
    })
    if (!other.ok) throw new Error(other.code)
    await gate.save([routine([{ do: "todo", title: "Write to Rowan" }])])
    expect(lastReason(gate.db, id)).toBe("routine_changed")
    expect(intentStatus(gate.db, other.intentId)?.state).toBe("pending")
  })
})

describe("the update that brings routines", () => {
  /** Takes the file back to the version before them. */
  function beforeTheUpdate(): void {
    gate.stop()
    const db = new DatabaseSync(gate.dbPath)
    db.exec(`DROP TABLE routine_since; DROP TABLE routine_intents;
      DROP TABLE routine_alerts; DROP TABLE routine_suggestions; DROP INDEX intents_edited_from;
      PRAGMA user_version = 36;`)
    db.close()
  }

  it("starts nothing but the brief, and keeps what the record vouches for and what waits", async () => {
    const waiting = propose(gate.db, gate.policy, {
      intent: sample("things.complete_todo"),
      origin: "proactive",
    })
    if (!waiting.ok) throw new Error(waiting.code)
    const record = gate.store.value
    beforeTheUpdate()
    gate.start()
    expect(gate.denied()).toBe(undefined)
    expect(gate.store.value).toBe(record)
    expect(state()).toEqual({
      verified: true,
      routines: [{ routine: BRIEF_ROUTINE, since: "2020-01-01T00:00:00.000Z" }],
    })
    expect(intentStatus(gate.db, waiting.intentId)?.state).toBe("pending")
    expect(routineOf(gate.db, waiting.intentId)).toBe(undefined)
    expect(verifyChain(gate.db).ok).toBe(true)
    await gate.save([BRIEF_ROUTINE, rentNote()])
    expect(inForce()).toHaveLength(2)
  })
})
