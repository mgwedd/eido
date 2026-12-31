import type { DatabaseSync } from "node:sqlite"
import type { GateRoutine } from "@eido/schemas"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { fakeModel } from "../access/access.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import {
  DAILY,
  EMAIL,
  MONTHLY,
  NEW_YORK,
  SINCE,
  TODO,
  fakeRoutineGate,
  inForce,
  reached,
  refusalOf,
  routine,
  runsOf,
  scheduled,
} from "./routines.test-support"
import type { FakeRoutineGate } from "./routines.test-support"
import { scheduleRoutines } from "./schedule"
import { routinesState } from "./state"
import { insertRun } from "./store"

let db: DatabaseSync
let gate: FakeRoutineGate

beforeEach(async () => {
  ;({ db } = await ledgerFixture())
  gate = fakeRoutineGate(inForce(routine()))
})

const slots = () =>
  gate.proposals.map(({ slot, step }) => `${slot} ${String(step)}`)

describe("a routine with a time", () => {
  test("proposes each step once on its day, at its time in the owner's zone", async () => {
    gate.routines = [inForce(routine({ steps: [EMAIL, TODO] }))]
    // 8:59 in New York on February 1.
    const h = scheduled(db, gate, "2027-02-01T13:59:00.000Z")
    await h.settled()
    expect(gate.proposals).toEqual([])
    await h.run("2027-02-01T13:59:00.000Z", "2027-02-01T14:05:00.000Z")
    expect(gate.proposals).toEqual([
      { routineId: "rent-note", id: "int_1", slot: "2027-02-01", step: 0 },
      { routineId: "rent-note", id: "int_2", slot: "2027-02-01", step: 1 },
    ])
    expect(gate.asked).toBe(2)
    expect(runsOf(db)).toEqual([
      { slot: "2027-02-01", state: "done", steps: ["proposed", "proposed"] },
    ])
  })

  test("missed while the Mac slept, runs once after it wakes, for the last time only", async () => {
    gate.routines = [inForce(routine({ when: DAILY }))]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    // Asleep for three mornings.
    await h.at("2027-02-04T18:00:00.000Z")
    await h.run("2027-02-04T18:00:00.000Z", "2027-02-04T18:05:00.000Z")
    expect(slots()).toEqual(["2027-02-01 0", "2027-02-04 0"])
    expect(runsOf(db)[0]).toEqual({
      slot: "2027-02-04",
      state: "done",
      late: true,
      steps: ["proposed"],
    })
  })

  test("missed while the Mac was off, is left out when the routine says so", async () => {
    gate.routines = [
      inForce(routine({ when: { ...DAILY, missed: "skip" }, alert: true })),
    ]
    const h = scheduled(db, gate, "2027-02-04T18:00:00.000Z")
    await h.settled()
    expect(gate.proposals).toEqual([])
    expect(gate.alerts).toEqual([])
    expect(runsOf(db)).toEqual([
      {
        slot: "2027-02-04",
        state: "skipped",
        leftOut: "asleep",
        steps: [],
      },
    ])
    await h.at("2027-02-05T14:00:00.000Z")
    expect(slots()).toEqual(["2027-02-05 0"])
  })

  test("missed while eido was stopped, as for an update, runs once after the start", async () => {
    gate.routines = [inForce(routine({ when: DAILY }))]
    const before = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await before.settled()
    before.s.stop()
    // Another process, after the time of two more days had passed.
    const after = scheduled(db, gate, "2027-02-03T18:00:00.000Z")
    await after.settled()
    expect(slots()).toEqual(["2027-02-01 0", "2027-02-03 0"])
    expect(runsOf(db)[0]).toMatchObject({ slot: "2027-02-03", late: true })
  })

  test("a few minutes late is not missed", async () => {
    gate.routines = [inForce(routine({ when: { ...DAILY, missed: "skip" } }))]
    const h = scheduled(db, gate, "2027-02-04T14:14:00.000Z")
    await h.settled()
    expect(runsOf(db)).toEqual([
      { slot: "2027-02-04", state: "done", steps: ["proposed"] },
    ])
  })

  test("that has to wait for the syncs was there in time all the same", async () => {
    gate.routines = [
      inForce(
        routine({
          when: { ...DAILY, missed: "skip" },
          steps: [{ do: "brief" }],
        })
      ),
    ]
    const h = scheduled(db, gate, "2027-02-04T14:12:00.000Z", {
      inputsReady: () => Promise.resolve(false),
    })
    await h.run("2027-02-04T14:12:00.000Z", "2027-02-04T14:22:00.000Z")
    expect(runsOf(db)).toEqual([
      { slot: "2027-02-04", state: "done", steps: ["done"] },
    ])
  })

  test("does nothing for a day before it was turned on, nor while it is paused", async () => {
    // Turned on at 9:30 on February 1, half an hour too late for that day.
    gate.routines = [inForce(routine(), "2027-02-01T14:30:00.000Z")]
    const h = scheduled(db, gate, "2027-02-02T18:00:00.000Z")
    await h.settled()
    gate.routines = [inForce(routine({ on: false }))]
    await h.at("2027-03-01T14:00:00.000Z")
    expect(gate.proposals).toEqual([])
    expect(runsOf(db)).toEqual([])
  })

  test("keeps its time across a clock change, and runs once in the hour that comes twice", async () => {
    gate.routines = [inForce(routine({ when: { ...DAILY, time: "01:30" } }))]
    // New York goes from 2:00 back to 1:00 AM on November 7, 2027.
    const h = scheduled(db, gate, "2027-11-06T05:30:00.000Z")
    await h.settled()
    await h.run("2027-11-07T05:25:00.000Z", "2027-11-07T06:35:00.000Z")
    await h.at("2027-11-08T06:29:00.000Z")
    expect(slots()).toEqual(["2027-11-06 0", "2027-11-07 0"])
    await h.at("2027-11-08T06:30:00.000Z")
    expect(slots()).toHaveLength(3)
  })

  test("follows the owner to another zone, and a trip west repeats no day", async () => {
    gate.routines = [inForce(routine({ when: DAILY }))]
    let zone = "Europe/Zurich"
    const h = scheduled(db, gate, "2027-02-02T08:00:00.000Z", {
      timezone: () => Promise.resolve(zone),
    })
    await h.settled()
    expect(slots()).toEqual(["2027-02-02 0"])
    // In Honolulu it is still February 1, and 9:00 on the 2nd comes again eleven hours later.
    zone = "Pacific/Honolulu"
    await h.at("2027-02-02T08:01:00.000Z")
    await h.at("2027-02-02T19:00:00.000Z")
    expect(slots()).toEqual(["2027-02-02 0"])
    await h.at("2027-02-03T19:00:00.000Z")
    expect(slots()).toEqual(["2027-02-02 0", "2027-02-03 0"])
  })

  test("does not run twice when the owner moves it to later the same day", async () => {
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    gate.routines = [
      inForce(
        routine({ when: { ...MONTHLY, time: "11:00" } }),
        "2027-02-01T14:30:00.000Z"
      ),
    ]
    await h.at("2027-02-01T16:00:00.000Z")
    expect(gate.asked).toBe(1)
  })

  test("stops after its last date and after its last run", async () => {
    gate.routines = [
      inForce(
        routine({ when: DAILY, ends: { type: "date", date: "2027-02-02" } })
      ),
      inForce(
        routine({ id: "twice", when: DAILY, ends: { type: "runs", runs: 2 } })
      ),
    ]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    for (const day of ["02", "03", "04"])
      await h.at(`2027-02-${day}T14:00:00.000Z`)
    expect(runsOf(db).map(({ slot }) => slot)).toEqual([
      "2027-02-02",
      "2027-02-01",
    ])
    expect(runsOf(db, "twice")).toHaveLength(2)
  })

  test.each([
    [
      "is made up for",
      "once" as const,
      { state: "done", late: true, steps: ["proposed"] },
    ],
    [
      "is written down as left out",
      "skip" as const,
      { state: "skipped", leftOut: "asleep", steps: [] },
    ],
  ])(
    "its last date %s when the Mac wakes only after the next would have come",
    async (_what, missed, run) => {
      gate.routines = [
        inForce(
          routine({
            when: { ...DAILY, missed },
            ends: { type: "date", date: "2027-02-02" },
          })
        ),
      ]
      const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
      await h.settled()
      await h.at("2027-02-03T15:00:00.000Z")
      await h.at("2027-02-04T15:00:00.000Z")
      expect(runsOf(db)).toEqual([
        { slot: "2027-02-02", ...run },
        { slot: "2027-02-01", state: "done", steps: ["proposed"] },
      ])
      expect(h.errors).toEqual([])
    }
  )

  test("a run that was left out does not use up one of its runs", async () => {
    gate.routines = [
      inForce(
        routine({
          when: { ...DAILY, missed: "skip" },
          ends: { type: "runs", runs: 1 },
        })
      ),
    ]
    const h = scheduled(db, gate, "2027-02-01T20:00:00.000Z")
    await h.settled()
    await h.at("2027-02-02T14:00:00.000Z")
    await h.at("2027-02-03T14:00:00.000Z")
    expect(slots()).toEqual(["2027-02-02 0"])
  })
})

describe("a number of runs", () => {
  const once = (over: Partial<GateRoutine> = {}) =>
    routine({
      when: DAILY,
      steps: [{ do: "ask", question: "What is new?" }, TODO],
      ends: { type: "runs", runs: 1 },
      ...over,
    })
  const FROM = "2027-02-01T00:00:00.000Z"
  /** Set while the run of 9:00 waits for the model. */
  const CHANGED = "2027-02-01T14:03:00.000Z"

  /** Starts the run of 9:00, changes the routine at 9:03, and lets the run finish at 9:05. */
  async function changed(after: GateRoutine) {
    gate.routines = [
      inForce(routine({ when: DAILY, steps: after.steps }), FROM),
    ]
    let ready = false
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
      model: () =>
        ready
          ? reached(
              fakeModel({
                reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
              })
            )()
          : Promise.reject(new Error("still loading")),
    })
    await h.settled()
    gate.routines = [inForce(after, FROM, CHANGED)]
    ready = true
    await h.at("2027-02-01T14:05:00.000Z")
    return h
  }

  test("counts a run from when it was done, as the gate does", async () => {
    const h = await changed(once())
    expect(slots()).toEqual(["2027-02-01 1"])
    await h.at("2027-02-02T14:00:00.000Z")
    expect(runsOf(db)).toHaveLength(1)
    expect(
      routinesState(db, gate.routines, NEW_YORK, new Date(CHANGED)).routines[0]
    ).toMatchObject({ runs: 1, ended: "runs" })
  })

  test("counts none that the same change stopped", async () => {
    const h = await changed(once({ when: { ...DAILY, time: "11:00" } }))
    expect(runsOf(db)[0]?.steps).toEqual([
      "not_run: stopped",
      "not_run: stopped",
    ])
    expect(slots()).toEqual([])
    await h.at("2027-02-02T16:00:00.000Z")
    await h.at("2027-02-03T16:00:00.000Z")
    expect(slots()).toEqual(["2027-02-02 1"])
  })
})

describe("a routine whose end the owner changed", () => {
  const daily = (ends: GateRoutine["ends"]) =>
    routine({ when: DAILY, ...(ends === undefined ? {} : { ends }) })
  const FROM = "2027-02-01T00:00:00.000Z"
  const CHANGED = "2027-02-05T15:00:00.000Z"

  test.each<
    [string, GateRoutine["ends"], GateRoutine["ends"], string[], number]
  >([
    [
      "its last date",
      { type: "date", date: "2027-02-02" },
      { type: "date", date: "2027-02-06" },
      ["2027-02-06 0"],
      1,
    ],
    [
      // The number counts from the change, whatever ran before it.
      "its last run",
      { type: "runs", runs: 2 },
      { type: "runs", runs: 2 },
      ["2027-02-06 0", "2027-02-07 0"],
      2,
    ],
  ])(
    "goes on after %s, and not for what passed in between",
    async (_what, before, after, slotsAfter, runs) => {
      gate.routines = [inForce(daily(before), FROM)]
      const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
      await h.settled()
      for (const day of ["02", "03", "04", "05"])
        await h.at(`2027-02-${day}T14:00:00.000Z`)
      gate.routines = [inForce(daily(after), FROM, CHANGED)]
      for (const at of ["05T15:01", "06T14:00", "07T14:00", "08T14:00"])
        await h.at(`2027-02-${at}:00.000Z`)
      expect(slots()).toEqual(["2027-02-01 0", "2027-02-02 0", ...slotsAfter])
      expect(
        routinesState(db, gate.routines, NEW_YORK, new Date(CHANGED))
          .routines[0]?.runs
      ).toBe(runs)
    }
  )

  test("that had not ended misses nothing", async () => {
    gate.routines = [inForce(daily(undefined), FROM)]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    // Asleep on the 2nd until 10:01, a minute after the owner set an end from the phone.
    gate.routines = [
      inForce(
        daily({ type: "runs", runs: 9 }),
        FROM,
        "2027-02-02T15:00:00.000Z"
      ),
    ]
    await h.at("2027-02-02T15:01:00.000Z")
    expect(slots()).toEqual(["2027-02-01 0", "2027-02-02 0"])
  })
})

test("a day when the clock was ahead holds no other up, and has no second run", async () => {
  gate.routines = [
    inForce(routine({ when: DAILY }), "2027-01-31T00:00:00.000Z"),
  ]
  const ahead = scheduled(db, gate, "2027-02-04T14:00:00.000Z")
  await ahead.settled()
  ahead.s.stop()
  const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
  await h.settled()
  for (const day of ["02", "03", "04", "05"])
    await h.at(`2027-02-${day}T14:00:00.000Z`)
  expect(slots()).toEqual([
    "2027-02-04 0",
    "2027-02-01 0",
    "2027-02-02 0",
    "2027-02-03 0",
    "2027-02-05 0",
  ])
  expect(gate.asked).toBe(5)
})

describe("a step that does not run", () => {
  test("is written down with the reason, told, and does not stop the next", async () => {
    gate.routines = [inForce(routine({ steps: [EMAIL, TODO] }))]
    gate.refusal = refusalOf("rules")
    const propose = gate.propose
    gate.propose = async (id, request) => {
      if (request.step === 1) gate.refusal = undefined
      return propose(id, request)
    }
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    await h.at("2027-02-01T14:01:00.000Z")
    expect(runsOf(db)).toEqual([
      {
        slot: "2027-02-01",
        state: "done",
        steps: ["not_run: rules", "proposed"],
      },
    ])
    // `alert` is off: what did not run is told all the same.
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: "2027-02-01", about: "not_run" },
    ])
    expect(gate.asked).toBe(2)
  })

  test.each([
    ["account", "account"],
    ["connection", "connection"],
    ["passed", "passed"],
    ["bad_request", "failed"],
  ])("refused as %s is %s", async (code, why) => {
    gate.refusal = refusalOf(code)
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(runsOf(db)[0]?.steps).toEqual([`not_run: ${why}`])
  })

  test("is none that the owner turned down, or that was replaced, before core heard of it", async () => {
    const propose = gate.propose
    gate.propose = async (id, request) => ({
      ...(await propose(id, request)),
      state: "rejected",
    })
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(runsOf(db)[0]).toMatchObject({ state: "done", steps: ["proposed"] })
    expect(gate.alerts).toEqual([])
  })

  test("because the gate is down waits, and runs once when it is back", async () => {
    const h = scheduled(db, gate, "2027-02-01T13:59:00.000Z")
    await h.settled()
    gate.down = true
    await h.run("2027-02-01T13:59:00.000Z", "2027-02-01T14:30:00.000Z")
    expect(runsOf(db)).toEqual([
      { slot: "2027-02-01", state: "running", steps: [] },
    ])
    gate.down = false
    await h.at("2027-02-01T14:31:00.000Z")
    expect(runsOf(db)[0]).toMatchObject({ state: "done", steps: ["proposed"] })
    expect(gate.proposals).toHaveLength(1)
  })

  test("a gate that locked its keys is waited for as one that is down", async () => {
    gate.refusal = refusalOf("locked", 503)
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    gate.refusal = undefined
    await h.at("2027-02-01T14:01:00.000Z")
    expect(runsOf(db)[0]?.steps).toEqual(["proposed"])
  })

  test("because something went wrong in the gate is tried for ten minutes, and proposed once", async () => {
    const { propose } = gate
    // It holds the change by the time that it fails.
    gate.propose = async (...args) => {
      await propose(...args)
      throw refusalOf("internal", 500)
    }
    gate.routines = [inForce(routine({ steps: [EMAIL, TODO] }))]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(runsOf(db)[0]).toMatchObject({ state: "running", steps: [] })
    expect(h.errors).toEqual([refusalOf("internal", 500)])
    gate.propose = propose
    await h.at("2027-02-01T14:01:00.000Z")
    expect(runsOf(db)[0]?.steps).toEqual(["proposed", "proposed"])
    expect(slots()).toEqual(["2027-02-01 0", "2027-02-01 1"])

    gate.propose = () => Promise.reject(refusalOf("internal", 500))
    await h.at("2027-03-01T14:00:00.000Z")
    await h.run("2027-03-01T14:00:00.000Z", "2027-03-01T14:08:00.000Z")
    expect(runsOf(db)[0]?.state).toBe("running")
    await h.at("2027-03-01T14:09:00.000Z")
    expect(runsOf(db)[0]?.steps[0]).toBe("not_run: failed")
  })

  test("still waiting when the next time comes is let go, so runs do not pile up", async () => {
    gate.routines = [
      inForce(routine({ when: DAILY }), "2027-02-01T00:00:00.000Z"),
    ]
    const h = scheduled(db, gate, "2027-02-01T13:59:00.000Z")
    await h.settled()
    gate.down = true
    for (const day of ["01", "02", "03"])
      await h.at(`2027-02-${day}T14:00:00.000Z`)
    gate.down = false
    await h.at("2027-02-03T14:01:00.000Z")
    expect(slots()).toEqual(["2027-02-03 0"])
    expect(runsOf(db)).toEqual([
      { slot: "2027-02-03", state: "done", steps: ["proposed"] },
      { slot: "2027-02-02", state: "done", steps: ["not_run: connection"] },
      { slot: "2027-02-01", state: "done", steps: ["not_run: connection"] },
    ])
    // Each is told as any step that did not run, once the gate can.
    expect(gate.alerts).toEqual(
      ["2027-02-01", "2027-02-02"].map((slot) => ({
        routineId: "rent-note",
        slot,
        about: "not_run",
      }))
    )
  })

  test("still waiting for the model when the next time comes is told, and what it did stays", async () => {
    gate.routines = [
      inForce(
        routine({
          when: DAILY,
          steps: [TODO, { do: "ask", question: "What is new?" }],
        }),
        "2027-02-01T00:00:00.000Z"
      ),
    ]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
      model: () => Promise.reject(new Error("still loading")),
    })
    await h.settled()
    expect(gate.alerts).toEqual([])
    await h.at("2027-02-02T14:00:00.000Z")
    expect(runsOf(db)[1]).toEqual({
      slot: "2027-02-01",
      state: "done",
      steps: ["proposed", "not_run: model"],
    })
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: "2027-02-01", about: "not_run" },
    ])
  })

  test("for want of the model is tried for ten minutes and then told", async () => {
    gate.routines = [
      inForce(routine({ steps: [{ do: "ask", question: "What is new?" }] })),
    ]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
      model: () => Promise.reject(new Error("still loading")),
    })
    await h.settled()
    for (let tries = 2; tries < 10; tries += 1)
      await h.at(`2027-02-01T14:${String(tries).padStart(2, "0")}:00.000Z`)
    expect(runsOf(db)[0]?.state).toBe("running")
    await h.at("2027-02-01T14:10:00.000Z")
    expect(runsOf(db)[0]).toMatchObject({
      state: "done",
      steps: ["not_run: model"],
    })
    expect(gate.alerts.map(({ about }) => about)).toEqual(["not_run"])
  })

  test("the brief is tried for an hour, and then told", async () => {
    gate.routines = [inForce(routine({ steps: [{ do: "brief" }] }))]
    db.exec("ALTER TABLE briefs RENAME TO briefs_away")
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    for (let tries = 1; tries < 15; tries += 1)
      await h.at(`2027-02-01T14:${String(tries).padStart(2, "0")}:00.000Z`)
    expect(h.errors).toHaveLength(15)
    expect(runsOf(db)[0]?.state).toBe("running")
    db.exec("ALTER TABLE briefs_away RENAME TO briefs")
    await h.at("2027-02-01T14:15:00.000Z")
    expect(runsOf(db)[0]).toMatchObject({ state: "done", steps: ["done"] })
    expect(gate.alerts).toEqual([])

    db.exec("ALTER TABLE briefs RENAME TO briefs_away")
    for (let tries = 0; tries < 60; tries += 1)
      await h.at(`2027-03-01T14:${String(tries).padStart(2, "0")}:00.000Z`)
    db.exec("ALTER TABLE briefs_away RENAME TO briefs")
    expect(runsOf(db)).toContainEqual({
      slot: "2027-03-01",
      state: "done",
      steps: ["not_run: failed"],
    })
    expect(gate.alerts.map(({ about }) => about)).toEqual(["not_run"])
  })

  test("because the routine changed or went during the run is stopped", async () => {
    const steps = [TODO, EMAIL, { ...EMAIL, subject: "Another one" }]
    gate.routines = [inForce(routine({ steps }))]
    const propose = gate.propose
    gate.propose = async (id, request) => {
      const answer = await propose(id, request)
      gate.routines = [inForce(routine({ steps: [TODO] }))]
      return answer
    }
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual(["2027-02-01 0"])
    expect(runsOf(db)[0]).toMatchObject({
      state: "done",
      steps: ["proposed", "not_run: stopped", "not_run: stopped"],
    })
  })

  test("another name or alert is no other routine", async () => {
    gate.routines = [inForce(routine({ steps: [TODO, EMAIL] }))]
    const propose = gate.propose
    gate.propose = async (id, request) => {
      gate.routines = [
        inForce(routine({ steps: [TODO, EMAIL], name: "Rent", alert: true })),
      ]
      return propose(id, request)
    }
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual(["2027-02-01 0", "2027-02-01 1"])
    expect(gate.alerts.map(({ about }) => about)).toEqual(["result"])
  })
})

describe("alerts", () => {
  test("a result is told only when the owner asked for it, and once", async () => {
    gate.routines = [
      inForce(routine({ alert: true })),
      inForce(routine({ id: "quiet" })),
    ]
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    await h.at("2027-02-01T14:01:00.000Z")
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: "2027-02-01", about: "result" },
    ])
  })

  test("one that the gate could not take is sent when it is back", async () => {
    gate.routines = [inForce(routine({ alert: true }))]
    const alert = gate.alert
    gate.alert = (...args) => {
      gate.down = true
      return alert(...args)
    }
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(runsOf(db)[0]?.state).toBe("running")
    gate.down = false
    gate.alert = alert
    await h.at("2027-02-01T14:01:00.000Z")
    expect(gate.alerts).toHaveLength(1)
    expect(runsOf(db)[0]?.state).toBe("done")
    expect(gate.asked).toBe(1)
  })

  test("one that the gate refuses does not hold the run open", async () => {
    gate.routines = [inForce(routine({ alert: true }))]
    gate.alert = () => Promise.reject(refusalOf("stopped"))
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
    await h.settled()
    expect(runsOf(db)[0]?.state).toBe("done")
    expect(h.errors).toHaveLength(1)
  })
})

describe("a run that a later date overtakes while the model works on it", () => {
  const ASK = { do: "ask" as const, question: "What is new?" }
  const WRITE = { do: "write" as const, request: "Add a to-do to call Rowan" }

  /** Starts the run of February 1, and has the model answer on the 2nd, before any tick. */
  async function slept(
    steps: GateRoutine["steps"],
    more: Partial<GateRoutine> = {}
  ) {
    gate.routines = [
      inForce(
        routine({ when: DAILY, steps, ...more }),
        "2027-02-01T00:00:00.000Z"
      ),
    ]
    let answer: (() => void) | undefined
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
      model: reached(
        fakeModel({
          before: () =>
            new Promise<void>((resolve) => {
              if (answer === undefined) answer = resolve
              else resolve()
            }),
          reply: ({ kind }) =>
            JSON.stringify(
              kind === "ask.plan"
                ? { terms: ["roof"], wants: "find" }
                : {
                    result: "intents",
                    intents: [
                      {
                        kind: "things.add_todo",
                        args: { title: "Call Rowan" },
                      },
                    ],
                  }
            ),
        })
      ),
    })
    await vi.waitFor(() => expect(answer).toBeDefined())
    h.set("2027-02-02T14:30:00.000Z")
    answer?.()
    await h.settled()
    return h
  }

  test("goes no further, and says of the rest that its time had passed", async () => {
    const h = await slept([ASK, TODO, EMAIL])
    expect(slots()).toEqual([])
    expect(runsOf(db)).toEqual([
      {
        slot: "2027-02-01",
        state: "done",
        steps: ["nothing", "not_run: passed", "not_run: passed"],
      },
    ])
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: "2027-02-01", about: "not_run" },
    ])
    await h.at("2027-02-02T14:31:00.000Z")
    expect(slots()).toEqual(["2027-02-02 1", "2027-02-02 2"])
    expect(h.errors).toEqual([])
  })

  test("hands over nothing that the model wrote", async () => {
    const h = await slept([WRITE, TODO])
    expect(gate.asked).toBe(0)
    expect(runsOf(db)[0]?.steps).toEqual(["not_run: passed", "not_run: passed"])
    await h.at("2027-02-02T14:31:00.000Z")
    expect(slots()).toEqual(["2027-02-02 0", "2027-02-02 1"])
  })

  test("goes on when the routine has no later date", async () => {
    await slept([ASK, TODO], { ends: { type: "date", date: "2027-02-01" } })
    expect(slots()).toEqual(["2027-02-01 1"])
  })
})

test("a step that only waited for its turn with the model did not run for want of it", async () => {
  const asks = (id: string) =>
    inForce(
      routine({
        id,
        when: DAILY,
        steps: [TODO, { do: "ask", question: "What is new?" }],
      }),
      "2027-02-01T00:00:00.000Z"
    )
  gate.routines = [asks("first"), asks("second")]
  const asked = vi.fn()
  const h = scheduled(db, gate, "2027-02-01T13:59:00.000Z", {
    model: reached(
      fakeModel({
        before: (_request, options) =>
          new Promise((_resolve, reject) => {
            asked()
            options?.signal?.addEventListener("abort", () =>
              reject(new Error("cut"))
            )
          }),
      })
    ),
  })
  await h.settled()
  h.nudge("2027-02-01T14:00:00.000Z")
  await vi.waitFor(() => expect(asked).toHaveBeenCalled())
  h.nudge("2027-02-02T14:00:00.000Z")
  await vi.waitFor(() => expect(runsOf(db, "second")).toHaveLength(2))
  h.s.stop()
  await h.settled()
  const again = scheduled(db, gate, "2027-02-02T14:01:00.000Z", {
    model: () => Promise.reject(new Error("still loading")),
  })
  await again.settled()
  expect(runsOf(db, "second")[1]).toMatchObject({
    slot: "2027-02-01",
    steps: ["proposed", "not_run: model"],
  })
})

describe("what a run reads", () => {
  const ASK = { do: "ask" as const, question: "What is new?" }
  const both = ["one", "two"].map((id) =>
    inForce(
      routine({ id, when: DAILY, steps: [ASK] }),
      "2027-02-01T00:00:00.000Z"
    )
  )

  test("is asked for and read again for each run, also when the Mac slept during the one before", async () => {
    gate.routines = both
    const log: string[] = []
    let ready = true
    let answer: (() => void) | undefined
    const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
      inputsReady: (since) => {
        log.push(`ready since ${since.toISOString()}`)
        return Promise.resolve(ready)
      },
      beforeReading: () => {
        log.push("read")
        return Promise.resolve()
      },
      model: reached(
        fakeModel({
          before: () =>
            new Promise<void>((resolve) => {
              if (answer === undefined) answer = resolve
              else resolve()
            }),
          reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
        })
      ),
    })
    await vi.waitFor(() => expect(answer).toBeDefined())
    expect(log).toEqual(["ready since 2027-02-01T14:00:00.000Z", "read"])
    // Two hours of sleep, and no tick yet when the model answers.
    ready = false
    h.set("2027-02-01T16:00:00.000Z")
    answer?.()
    await h.settled()
    expect(runsOf(db, "one")[0]?.state).toBe("done")
    expect(runsOf(db, "two")[0]?.state).toBe("running")
    expect(log.slice(2)).toEqual(["ready since 2027-02-01T14:03:00.000Z"])
    ready = true
    await h.at("2027-02-01T16:01:00.000Z")
    expect(runsOf(db, "two")[0]?.state).toBe("done")
    expect(log.slice(3)).toEqual([
      "ready since 2027-02-01T14:03:00.000Z",
      "read",
    ])
  })

  test("is waited for no longer when the clock is put back meanwhile", async () => {
    gate.routines = both.slice(0, 1)
    const since: string[] = []
    const h = scheduled(db, gate, "2027-02-01T20:00:00.000Z", {
      model: reached(
        fakeModel({
          reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
        })
      ),
      inputsReady: (from) => {
        since.push(from.toISOString())
        return Promise.resolve(false)
      },
    })
    await h.settled()
    await h.at("2027-02-01T20:05:00.000Z")
    await h.run("2027-02-01T14:59:00.000Z", "2027-02-01T15:09:00.000Z")
    expect(runsOf(db, "one")[0]?.state).toBe("running")
    expect(since.at(-1)).toBe("2027-02-01T15:00:00.000Z")
    await h.at("2027-02-01T15:10:00.000Z")
    expect(runsOf(db, "one")[0]?.state).toBe("done")
  })
})

test("a routine that cannot be looked at keeps no other from running", async () => {
  gate.routines = [
    inForce(routine({ id: "broken" }), "no date"),
    inForce(routine()),
  ]
  const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
  await h.settled()
  expect(h.errors).toHaveLength(1)
  expect(slots()).toEqual(["2027-02-01 0"])
})

test("stopping cuts off the model, and the step goes on after the start", async () => {
  gate.routines = [
    inForce(routine({ steps: [{ do: "ask", question: "What is new?" }] })),
  ]
  const asked = vi.fn()
  const waits = fakeModel({
    before: (_request, options) =>
      new Promise((_resolve, reject) => {
        asked()
        options?.signal?.addEventListener("abort", () =>
          reject(new Error("cut"))
        )
      }),
  })
  const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
    model: reached(waits),
  })
  await vi.waitFor(() => expect(asked).toHaveBeenCalled())
  h.s.stop()
  await h.settled()
  expect(runsOf(db)).toEqual([
    { slot: "2027-02-01", state: "running", steps: [] },
  ])
  const again = scheduled(db, gate, "2027-02-01T15:00:00.000Z", {
    model: reached(
      fakeModel({
        reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
      })
    ),
  })
  await again.settled()
  // Nothing about it is in the index.
  expect(runsOf(db)[0]).toMatchObject({ state: "done", steps: ["nothing"] })
})

test("a run that is past its question is still with the worker that asked it", async () => {
  gate.routines = [
    inForce(
      routine({ steps: [{ do: "ask", question: "What is new?" }, TODO] })
    ),
  ]
  const { propose } = gate
  let answer: () => void = () => undefined
  const proposed = vi.fn()
  gate.propose = async (id, request) => {
    proposed()
    await new Promise<void>((resolve) => {
      answer = resolve
    })
    return propose(id, request)
  }
  const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z", {
    model: reached(
      fakeModel({
        reply: () => JSON.stringify({ terms: ["roof"], wants: "find" }),
      })
    ),
  })
  await vi.waitFor(() => expect(proposed).toHaveBeenCalled())
  const list = vi.spyOn(gate, "list")
  h.nudge("2027-02-01T14:01:00.000Z")
  await vi.waitFor(() => expect(list).toHaveBeenCalled())
  answer()
  await h.settled()
  expect(proposed).toHaveBeenCalledTimes(1)
  expect(runsOf(db)[0]).toMatchObject({
    state: "done",
    steps: ["nothing", "proposed"],
  })
})

test("uses the real clock and timer by default", async () => {
  gate.routines = []
  const s = scheduleRoutines(db, {
    gate,
    targets: {},
    passwordsOf: () => [],
    timezone: () => Promise.resolve("Etc/UTC"),
    own: () => new Set(),
  })
  await s.whenIdle()
  s.stop()
  expect(db.prepare("SELECT routines_json FROM routine_list").get()).toEqual({
    routines_json: '{"routines":[]}',
  })
})

test("a run left open from before the last ones is not carried on beside them", async () => {
  // Cut off on January 1 and never begun; the Mac was off until February.
  insertRun(db, {
    routine: routine(),
    slot: "2027-01-01",
    at: new Date(SINCE),
    state: "running",
  })
  const h = scheduled(db, gate, "2027-02-01T14:00:00.000Z")
  await h.settled()
  expect(slots()).toEqual(["2027-02-01 0"])
  expect(runsOf(db)[1]).toEqual({
    slot: "2027-01-01",
    state: "skipped",
    leftOut: "newer",
    steps: [],
  })
})
