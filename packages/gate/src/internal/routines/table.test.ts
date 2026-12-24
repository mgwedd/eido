import { DatabaseSync } from "node:sqlite"
import { BRIEF_ROUTINE, FIRST_ROUTINES } from "@eido/schemas"
import type { GateRoutine } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append, verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { intentStatus, lastReason, propose } from "../intents"
import { OpensAccess, OwnerTableInvalid } from "../owner-table"
import {
  auditRows,
  controlAuthorization,
  sample,
  WEBAUTHN,
} from "../test-fixtures"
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
  RoutinesStale,
  routinesState,
  routinesTable,
  stopRoutines,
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
const stop = (routines: readonly GateRoutine[]) =>
  stopRoutines(gate.db, replacing(routines))
const paused = (own: GateRoutine): GateRoutine => ({ ...own, on: false })

/** What the routine proposed for this date, by its id. */
async function proposed(id: string, slot: string, step = 0): Promise<string> {
  const reply = await gate.propose(id, { slot, step })
  expect(reply.status).toBe(201)
  return resultOf(reply).id
}

describe("the routines in force", () => {
  it("are the morning brief alone until the owner signs some", () => {
    expect(state()).toEqual({
      verified: true,
      routines: [{ routine: BRIEF_ROUTINE, since: "2020-01-01T00:00:00.000Z" }],
    })
  })

  it("are what the owner signed, each from when it began to count", () => {
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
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

  it("may be none at all, which is not the same as never signed", () => {
    gate.signRoutines([])
    expect(state()).toEqual({ verified: true, routines: [] })
  })

  it("count from the change only when they are new, resumed or start differently", () => {
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
    at("2027-02-10T08:00:00.000Z")
    gate.signRoutines([
      { ...BRIEF_ROUTINE, when: daily },
      rentNote({ name: "Rent", alert: true }),
    ])
    expect(sinceOf("rent-note")).toBe(NOW)
    expect(sinceOf("morning-brief")).toBe("2027-02-10T08:00:00.000Z")

    at("2027-02-11T08:00:00.000Z")
    stop([paused(rentNote({ name: "Rent", alert: true }))])
    expect(sinceOf("rent-note")).toBe(NOW)
    at("2027-02-12T08:00:00.000Z")
    gate.signRoutines([rentNote()])
    expect(sinceOf("rent-note")).toBe("2027-02-12T08:00:00.000Z")
  })

  it("count from the signature when the gate's own note of it is gone", () => {
    gate.signRoutines([{ ...BRIEF_ROUTINE, when: daily }])
    gate.db.exec("DELETE FROM routine_since")
    expect(sinceOf("morning-brief")).toBe(NOW)
  })
})

describe("invariant: only a passkey turns on, changes or resumes a routine", () => {
  const signed = [BRIEF_ROUTINE, rentNote()]
  beforeEach(() => {
    gate.signRoutines(signed)
  })

  it.each<[string, () => GateRoutine[]]>([
    ["a new routine", () => [...signed, rentNote({ id: "second" })]],
    ["another day", () => [BRIEF_ROUTINE, rentNote({ when: monthly(2) })]],
    ["an alert", () => [BRIEF_ROUTINE, rentNote({ alert: true })]],
    [
      "another recipient",
      () => [
        routine([
          {
            do: "email",
            account: "gmail",
            to: ["mallory@evil.example"],
            subject: "Rent",
            body: "Hello",
          },
        ]),
      ],
    ],
    ["another step", () => [routine([...rentNote().steps, { do: "brief" }])]],
    [
      "a change hidden behind a pause",
      () => [paused(rentNote({ when: monthly(3) }))],
    ],
  ])("refuses %s without one", (_what, next) => {
    expect(() => stop(next())).toThrow(OpensAccess)
    expect(inForce()).toEqual(signed)
  })

  it("refuses to resume without one, and resumes with one", () => {
    stop([BRIEF_ROUTINE, paused(rentNote())])
    expect(() => stop(signed)).toThrow(OpensAccess)
    expect(inForce()).toEqual([BRIEF_ROUTINE, paused(rentNote())])
    gate.signRoutines(signed)
    expect(inForce()).toEqual(signed)
  })

  it("refuses to store a list without its signature, or with one over another list", () => {
    const next = replacing([...signed, rentNote({ id: "second" })])
    expect(() => routinesTable.set(gate.db, next)).toThrow()
    const other = routinesTable.prepare(gate.db, replacing([]))
    expect(() =>
      routinesTable.set(gate.db, next, {
        config: WEBAUTHN,
        request: gate.sign(other),
      })
    ).toThrow()
    // Nor one from a key the owner never enrolled here.
    const prepared = routinesTable.prepare(gate.db, next)
    const stranger = controlAuthorization(new DatabaseSyncOfNobody(), {
      ...prepared,
      payload: canonicalize(next),
    })
    expect(() => routinesTable.set(gate.db, next, stranger)).toThrow()
    expect(inForce()).toEqual(signed)
  })

  it("refuses a signature over a list that changed while the owner signed", () => {
    const next = replacing([...signed, rentNote({ id: "second" })])
    const prepared = routinesTable.prepare(gate.db, next)
    stop([BRIEF_ROUTINE])
    expect(() =>
      routinesTable.set(gate.db, next, {
        config: WEBAUTHN,
        request: gate.sign(prepared),
      })
    ).toThrow(RoutinesStale)
    expect(inForce()).toEqual([BRIEF_ROUTINE])
  })
})

/** Takes the one insert `controlAuthorization` makes, so the key it signs with is unknown here. */
class DatabaseSyncOfNobody extends DatabaseSync {
  constructor() {
    super(":memory:")
    this.exec(
      "CREATE TABLE credentials (credential_id TEXT, public_key TEXT, sign_count INTEGER, created_at TEXT)"
    )
  }
}

describe("invariant: pausing and deleting a routine take no passkey", () => {
  it("stops one, then deletes it, and says so in the log", () => {
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
    stop([BRIEF_ROUTINE, paused(rentNote())])
    expect(inForce()).toEqual([BRIEF_ROUTINE, paused(rentNote())])
    stop([BRIEF_ROUTINE])
    expect(inForce()).toEqual([BRIEF_ROUTINE])
    expect(
      auditRows(gate.db).filter((row) => row.action === "routines.stopped")
    ).toHaveLength(2)
    expect(gate.denied()).toBe(undefined)
  })

  it("stops the first brief before anything was ever signed", () => {
    stop([])
    expect(state()).toEqual({ verified: true, routines: [] })
  })

  it("lasts over a restart, and ends when the owner signs again", () => {
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
    stop([BRIEF_ROUTINE])
    gate.stop()
    gate.start()
    expect(inForce()).toEqual([BRIEF_ROUTINE])
    gate.signRoutines([rentNote()])
    expect(inForce()).toEqual([rentNote()])
  })

  it("writes nothing for a list that is as it was", () => {
    gate.signRoutines([rentNote()])
    const rows = auditRows(gate.db).length
    stop([rentNote()])
    expect(auditRows(gate.db)).toHaveLength(rows)
  })

  it("refuses a list made from one that was replaced since", () => {
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
    const early = replacing([BRIEF_ROUTINE])
    stop([rentNote()])
    expect(() => stopRoutines(gate.db, early)).toThrow(RoutinesStale)
    expect(inForce()).toEqual([rentNote()])
  })
})

describe("invariant: a list changed behind the gate counts for nothing", () => {
  const evil = [rentNote({ name: "Planted", id: "planted" })]
  const FIRST = { verified: false, routines: FIRST_ROUTINES }
  const now = () => ({
    verified: state().verified,
    routines: inForce(),
  })
  beforeEach(() => {
    gate.signRoutines([rentNote()])
  })

  it.each<[string, () => void]>([
    [
      "a rewritten list with a matching hash",
      () => {
        const value = { routines: evil, replaces: "0".repeat(64) }
        gate.db
          .prepare(
            "UPDATE approved_routines SET payload_json = ?, payload_hash = ?"
          )
          .run(canonicalize(value), payloadHash(value))
      },
    ],
    ["a deleted one", () => gate.db.exec("DELETE FROM approved_routines")],
    [
      "a planted pause that adds one",
      () => {
        const value = { routines: evil, replaces: "0".repeat(64) }
        const { seq } = append(gate.db, {
          actor: "owner",
          action: "routines.stopped",
          target: "routines",
          detailHash: payloadHash(value),
        })
        gate.db
          .prepare(
            "INSERT INTO control_narrowed (target, payload_json, payload_hash, base_approval_id, audit_seq) VALUES ('routines', ?, ?, NULL, ?)"
          )
          .run(canonicalize(value), payloadHash(value), seq)
      },
    ],
  ])("%s", (_what, change) => {
    change()
    expect(now()).toEqual(FIRST)
    // It cannot be paused either: nobody knows what would be left.
    expect(() => stop([])).toThrow()
  })

  it("a deleted pause does not resume what was paused", () => {
    stop([paused(rentNote())])
    gate.db.exec("DELETE FROM control_narrowed")
    expect(now()).toEqual(FIRST)
  })

  it("the same without the protected record, as in a development gate", () => {
    gate.stop()
    const db = new DatabaseSync(gate.dbPath)
    try {
      expect(routinesState(db).verified).toBe(true)
      const value = { routines: evil, replaces: "0".repeat(64) }
      db.prepare(
        "UPDATE approved_routines SET payload_json = ?, payload_hash = ?"
      ).run(canonicalize(value), payloadHash(value))
      expect(routinesState(db)).toMatchObject({ verified: false })
    } finally {
      db.close()
      gate.start()
    }
  })
})

describe("what cannot be signed", () => {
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
  ])("%s", (_what, routines, problem) => {
    expect(() => routinesTable.prepare(gate.db, replacing(routines))).toThrow(
      new OwnerTableInvalid(`invalid routines: ${problem}`)
    )
  })
})

describe("what waits when a routine changes", () => {
  beforeEach(() => {
    gate.signRoutines([rentNote()])
    at("2027-02-01T15:00:00.000Z")
  })

  it("stays while its routine is paused, or changed in anything but its steps", async () => {
    const id = await proposed("rent-note", "2027-02-01")
    stop([paused(rentNote())])
    expect(intentStatus(gate.db, id)?.state).toBe("pending")
    gate.signRoutines([rentNote({ when: monthly(2), alert: true })])
    expect(intentStatus(gate.db, id)?.state).toBe("pending")
  })

  it("goes when its routine is deleted, without a passkey", async () => {
    const id = await proposed("rent-note", "2027-02-01")
    stop([])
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
    gate.signRoutines([routine([{ do: "todo", title: "Write to Rowan" }])])
    expect(lastReason(gate.db, id)).toBe("routine_changed")
    expect(intentStatus(gate.db, other.intentId)?.state).toBe("pending")
  })
})

describe("the update that brings routines", () => {
  /** Takes the file back to the version before them. */
  function beforeTheUpdate(): void {
    gate.stop()
    const db = new DatabaseSync(gate.dbPath)
    db.exec(`DROP TABLE approved_routines; DROP TABLE routine_since; DROP TABLE routine_intents;
      DROP TABLE routine_alerts; DROP TABLE routine_suggestions; DROP INDEX intents_edited_from;
      PRAGMA user_version = 36;`)
    db.close()
  }

  it("starts nothing but the brief, and keeps what the record vouches for and what waits", () => {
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
    gate.signRoutines([BRIEF_ROUTINE, rentNote()])
    expect(inForce()).toHaveLength(2)
  })
})
