import type { DatabaseSync } from "node:sqlite"
import { beforeEach, expect, test } from "vitest"
import { validateCoreApiRoutines } from "@eido/schemas"
import type { GateRoutine } from "@eido/schemas"
import { openIndex } from "../index/schema"
import { activateDataLedger } from "../ledger/db"
import { insertObligation } from "../ledger/index"
import { LEDGER_MIGRATIONS } from "../ledger/migration"
import { addDocs, ledgerFixture, sha } from "../ledger/ledger.test-support"
import {
  DAILY,
  MONTHLY,
  NEW_YORK,
  SINCE,
  TODO,
  fakeRoutineGate,
  inForce,
  refusalOf,
  routine,
  runsOf,
  scheduled,
} from "./routines.test-support"
import { routinesState } from "./state"
import { insertRun } from "./store"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  ;({ db } = fixture)
  entityId = fixture.property.id
})

const NOW = new Date("2027-02-10T17:00:00.000Z")
const stateOf = (over: Partial<GateRoutine> = {}, now = NOW) => {
  const state = routinesState(db, [inForce(routine(over))], NEW_YORK, now)
  expect(validateCoreApiRoutines(state).ok).toBe(true)
  return state.routines[0]
}

const TODO_WORDS = "add the to-do “Check the rent for {month}”"

test("says when a routine runs next, and what its last runs came to", async () => {
  const gate = fakeRoutineGate(
    inForce(routine({ when: DAILY, steps: [TODO, TODO] }))
  )
  const h = scheduled(db, gate, "2027-02-08T14:00:00.000Z")
  await h.settled()
  gate.refusal = refusalOf("rules")
  await h.at("2027-02-09T18:00:00.000Z")
  expect(stateOf({ when: DAILY })).toEqual({
    id: "rent-note",
    next: "2027-02-11T14:00:00.000Z",
    runs: 2,
    history: [
      {
        slot: "2027-02-09",
        at: "2027-02-09T18:00:00.000Z",
        state: "done",
        late: true,
        steps: [
          { do: "todo", words: TODO_WORDS, outcome: "not_run", why: "rules" },
          { do: "todo", words: TODO_WORDS, outcome: "not_run", why: "rules" },
        ],
      },
      {
        slot: "2027-02-08",
        at: "2027-02-08T14:00:00.000Z",
        state: "done",
        steps: [
          { do: "todo", words: TODO_WORDS, outcome: "proposed" },
          { do: "todo", words: TODO_WORDS, outcome: "proposed" },
        ],
      },
    ],
  })
})

test("a run keeps the words of what it did after the owner changed the routine", async () => {
  const gate = fakeRoutineGate(inForce(routine({ when: DAILY, steps: [TODO] })))
  const h = scheduled(db, gate, "2027-02-08T14:00:00.000Z")
  await h.settled()
  const steps = [{ do: "todo" as const, title: "Call Rowan" }]
  gate.routines = [inForce(routine({ when: DAILY, steps }))]
  await h.at("2027-02-09T14:00:00.000Z")
  expect(
    stateOf({ when: DAILY, steps })?.history.map((run) => run.steps[0]?.words)
  ).toEqual(["add the to-do “Call Rowan”", TODO_WORDS])
})

test("one that is paused, has ended or waits for mail has no next time", () => {
  expect(stateOf()?.next).toBe("2027-03-01T14:00:00.000Z")
  expect(stateOf({ on: false })).not.toHaveProperty("next")
  expect(stateOf({ when: { type: "mail", answers: true } })).not.toHaveProperty(
    "next"
  )
  const last = { ends: { type: "date" as const, date: "2027-02-20" } }
  // No more time comes before the last date, though that date is still ahead.
  expect(stateOf(last)).not.toHaveProperty("next")
  expect(stateOf(last)).not.toHaveProperty("ended")
  expect(stateOf(last, new Date("2027-02-21T17:00:00.000Z"))).toMatchObject({
    ended: "date",
  })
})

test("counts the runs that happened since it was turned on", () => {
  const on = (slot: string, at: string, state: "done" | "skipped") =>
    insertRun(db, { routine: routine(), slot, at: new Date(at), state })
  on("2027-01-01", "2027-01-01T14:00:00.000Z", "done")
  on("2027-02-01", "2027-02-01T14:00:00.000Z", "done")
  on("2027-02-02", "2027-02-02T14:00:00.000Z", "skipped")
  expect(stateOf({ ends: { type: "runs", runs: 1 } })).toMatchObject({
    runs: 1,
    ended: "runs",
  })
})

test("a bill gives the next time of a routine that waits for one", async () => {
  const when = { type: "bill" as const, daysBefore: 3, time: "09:00" }
  expect(stateOf({ when })).not.toHaveProperty("next")
  const [docId = ""] = addDocs(db, [
    {
      sha256: sha("water"),
      source: "gmail",
      sourceRef: "water",
      mime: "message/rfc822",
      entityId,
      body: "Amount due",
    },
  ])
  for (const dueAt of ["2027-02-20", "2027-02-12", "2027-02-25"])
    await insertObligation(db, {
      entityId,
      action: `Pay by ${dueAt}`,
      dueAt,
      status: "open",
      docId,
      span: { start: 0, end: 6 },
    })
  expect(stateOf({ when })?.next).toBe("2027-02-17T14:00:00.000Z")
})

test("shows the last twelve runs", () => {
  for (let day = 1; day <= 14; day += 1) {
    const slot = `2027-02-${String(day).padStart(2, "0")}`
    insertRun(db, {
      routine: routine({ when: MONTHLY }),
      slot,
      at: new Date(`${slot}T14:00:00.000Z`),
      state: "done",
    })
  }
  const slots = stateOf()?.history.map(({ slot }) => slot)
  expect(slots).toHaveLength(12)
  expect(slots?.[0]).toBe("2027-02-14")
})

test("the briefs from before routines are its runs, so the day of the update makes no second one", async () => {
  const old = openIndex(":memory:")
  for (const sql of LEDGER_MIGRATIONS.slice(0, -1)) old.exec(sql)
  old
    .prepare("INSERT INTO ledger_schema (id, version) VALUES (1, ?)")
    .run(LEDGER_MIGRATIONS.length - 1)
  old
    .prepare(
      `INSERT INTO briefs (id, for_date, generated_at, window_start, window_end, lines_json, coverage_json)
       VALUES ('brief-2027-02-10', '2027-02-10', '2027-02-10T12:00:00.000Z', ?, ?, '[]', '{}')`
    )
    .run(SINCE, SINCE)
  activateDataLedger(old)
  const made = [{ slot: "2027-02-10", state: "done", steps: ["done"] }]
  expect(runsOf(old, "morning-brief")).toEqual(made)
  const gate = fakeRoutineGate()
  gate.down = true
  // 7:30 in New York, half an hour after the brief of the version before.
  const h = scheduled(old, gate, "2027-02-10T12:30:00.000Z")
  await h.settled()
  expect(runsOf(old, "morning-brief")).toEqual(made)
})
