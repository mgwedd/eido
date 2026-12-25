import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { sha } from "../context/context.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import {
  TODO,
  fakeRoutineGate,
  inForce,
  receive,
  refusalOf,
  routine,
  runsOf,
  scheduled,
} from "./routines.test-support"
import type { FakeRoutineGate } from "./routines.test-support"

// More mail in a day than a routine may run for.

/** Six companies, whose mail counts as the landlord's does. */
const DESKS = Array.from({ length: 6 }, (_, n) => `hill${String(n)}.example`)

let db: DatabaseSync
let entityId: string
let gate: FakeRoutineGate

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const fixture = await ledgerFixture()
  ;({ db } = fixture)
  entityId = fixture.property.id
  gate = fakeRoutineGate(
    inForce(
      routine({
        when: {
          type: "mail",
          answers: false,
          people: { name: "The street", match: ["hill.example", ...DESKS] },
        },
        steps: [TODO],
      })
    )
  )
  receive(db, entityId, "2026-12-01T08:00:00.000Z", {
    id: "first",
    from: "news@lake.example",
    date: "2026-11-30T08:00:00.000Z",
  })
})
afterEach(() => {
  vi.useRealTimers()
})

/** So many mails from six companies in turn, all read at 12:00 in New York on January 10. */
function arrive(count: number): void {
  receive(
    db,
    entityId,
    "2027-01-10T17:00:00.000Z",
    ...Array.from({ length: count }, (_, n) => ({
      id: `m${String(n + 1)}`,
      from: `desk@hill${String(n % 6)}.example`,
      date: `2027-01-10T16:00:${String(n).padStart(2, "0")}.000Z`,
    }))
  )
}
const slots = () => gate.proposals.map(({ slot }) => slot)
const mails = (from: number, to: number) =>
  Array.from(
    { length: to - from + 1 },
    (_, n) => `mail:${sha(`m${String(from + n)}`)}`
  )

test("what is too many for a day has no run then, and runs the next day, oldest first", async () => {
  arrive(23)
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  await h.at("2027-01-10T20:00:00.000Z")
  expect(slots()).toEqual(mails(1, 20))
  expect(
    db.prepare("SELECT count(*) AS n FROM routine_runs").get()?.["n"]
  ).toBe(20)
  await h.at("2027-01-11T17:02:00.000Z")
  expect(slots()).toEqual(mails(1, 23))
  expect(h.errors).toEqual([])
})

test.each([
  ["another company", "news@hill0.example"],
  ["the same company, whose turn is next", "news@hill.example"],
])(
  "one who writes 21 mails a day holds up no answer of %s",
  async (_who, from) => {
    const h = scheduled(db, gate, "2027-01-10T16:59:00.000Z")
    await h.settled()
    // A minute later each day, so that the runs of the day before are a day old.
    for (const [n, day] of ["10", "11", "12", "13"].entries()) {
      receive(
        db,
        entityId,
        `2027-01-${day}T17:00:00.000Z`,
        ...Array.from({ length: 21 }, (_, at) => ({
          id: `${day}-${String(at + 1)}`,
          from,
          date: `2027-01-${day}T16:00:00.000Z`,
        }))
      )
      await h.at(`2027-01-${day}T17:0${String(n + 1)}:00.000Z`)
    }
    receive(db, entityId, "2027-01-13T17:04:30.000Z", {
      id: "reply",
      date: "2027-01-13T17:04:10.000Z",
    })
    await h.at("2027-01-13T17:05:00.000Z")
    if (from === "news@hill.example") {
      // It had its five that day, and takes the first of the next.
      expect(slots()).toHaveLength(20)
      await h.at("2027-01-14T17:06:00.000Z")
      expect(slots()).toHaveLength(25)
      expect(slots()).toContain(`mail:${sha("reply")}`)
    } else {
      expect(slots()).toHaveLength(21)
      expect(slots().at(-1)).toBe(`mail:${sha("reply")}`)
    }
    expect(slots().slice(0, 6)).toEqual(
      ["10-1", "10-2", "10-3", "10-4", "10-5", "10-6"].map(
        (id) => `mail:${sha(id)}`
      )
    )
  }
)

test("what ran while the clock was ahead uses up no day before it", async () => {
  arrive(21)
  const ahead = scheduled(db, gate, "2027-01-20T17:00:00.000Z")
  await ahead.settled()
  ahead.s.stop()
  expect(slots()).toHaveLength(20)
  expect(gate.alerts).toHaveLength(1)
  receive(
    db,
    entityId,
    "2027-01-10T18:00:00.000Z",
    ...Array.from({ length: 24 }, (_, n) => ({
      id: `n${String(n + 1)}`,
      from: `desk@hill${String(n % 6)}.example`,
      date: "2027-01-10T17:59:00.000Z",
    }))
  )
  const h = scheduled(db, gate, "2027-01-10T18:01:00.000Z")
  await h.settled()
  expect(slots()).toHaveLength(40)
  expect(gate.alerts).toHaveLength(2)
})

test("the owner is told once that day, also when the gate cannot be reached at first", async () => {
  arrive(22)
  const { alert } = gate
  gate.alert = () => Promise.reject(refusalOf("unavailable", 503))
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  expect(gate.alerts).toEqual([])
  gate.alert = alert
  for (const at of ["17:02", "17:03", "23:00"])
    await h.at(`2027-01-10T${at}:00.000Z`)
  h.s.stop()
  const again = scheduled(db, gate, "2027-01-10T23:30:00.000Z")
  await again.settled()
  expect(gate.alerts).toEqual([
    { routineId: "rent-note", slot: mails(21, 21)[0], about: "more" },
  ])
  expect(h.errors).toEqual([])
})

test("an alert that the gate refuses is not tried again that day", async () => {
  arrive(21)
  const alert = vi.fn(() => Promise.reject(refusalOf("limit")))
  gate.alert = alert
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  await h.at("2027-01-10T17:02:00.000Z")
  expect(alert).toHaveBeenCalledTimes(1)
  expect(h.errors).toHaveLength(1)
})

test("a run counts for the day in which it was done, as the gate counts it", async () => {
  const h = scheduled(db, gate, "2027-01-10T16:59:00.000Z")
  await h.settled()
  arrive(20)
  gate.down = true
  await h.at("2027-01-10T17:01:00.000Z")
  expect(runsOf(db)).toHaveLength(12)
  expect(slots()).toEqual([])
  gate.down = false
  receive(db, entityId, "2027-01-10T18:59:00.000Z", {
    id: "m21",
    date: "2027-01-10T18:58:00.000Z",
  })
  await h.at("2027-01-10T19:00:00.000Z")
  expect(slots()).toEqual(mails(1, 20))
  await h.at("2027-01-11T17:02:00.000Z")
  expect(slots()).toHaveLength(20)
  await h.at("2027-01-11T19:01:00.000Z")
  expect(slots()).toEqual(mails(1, 21))
})

test("one that has ended leaves nothing over, and tells nobody", async () => {
  const [entry] = gate.routines
  if (entry === undefined) throw new Error("no routine")
  gate.routines = [
    {
      ...entry,
      routine: { ...entry.routine, ends: { type: "runs", runs: 20 } },
    },
  ]
  arrive(22)
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  await h.at("2027-01-11T17:02:00.000Z")
  expect(slots()).toHaveLength(20)
  expect(gate.alerts).toEqual([])
})

test("invariant: mail that came while a routine had ended starts nothing when it goes on", async () => {
  const [entry] = gate.routines
  if (entry === undefined) throw new Error("no routine")
  const until = (runs: number, endsSince: string) => {
    gate.routines = [
      {
        ...entry,
        routine: { ...entry.routine, ends: { type: "runs", runs } },
        endsSince,
      },
    ]
  }
  until(1, entry.since)
  arrive(3)
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  // The number counts again from the change.
  until(1, "2027-01-10T18:00:00.000Z")
  await h.at("2027-01-10T18:01:00.000Z")
  expect(slots()).toEqual(mails(1, 1))
  receive(db, entityId, "2027-01-10T19:00:00.000Z", {
    id: "m4",
    date: "2027-01-10T18:59:00.000Z",
  })
  await h.at("2027-01-10T19:01:00.000Z")
  expect(slots()).toEqual([...mails(1, 1), ...mails(4, 4)])
})
