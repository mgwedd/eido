import { describe, expect, test } from "vitest"
import {
  BRIEF_ROUTINE,
  validateGateRoutine,
  type GateRoutine,
  type GateRoutineProposal,
} from "@eido/schemas"
import {
  carriedOver,
  routineId,
  same,
  startOf,
  swapSteps,
  withAccount,
  withChange,
  withEnds,
  withRoutine,
} from "../lib/routines/edit"
import { nextInWords, shortDate } from "../lib/routines/dates"
import { gapsOf } from "../lib/routines/gaps"
import { comingRuns, pastRuns, standingOf } from "../lib/routines/runs"
import { textPieces } from "../lib/routines/shown"
import {
  everything,
  plants,
  proposals,
  rentNote,
  roundUp,
  routineRuns,
  ROUTINES_NOW,
} from "./fixtures/routines"

const NEW_YORK = "America/New_York"
const ACCOUNTS = [{ connector: "gmail", label: "ada@home.example (Gmail)" }]

describe("a new routine's id", () => {
  test.each([
    ["Note to the landlord!", "note-to-the-landlord-1f2e3d4c"],
    ["  Über 24 h ", "ber-24-h-1f2e3d4c"],
    ["…", "1f2e3d4c"],
    [
      "A name that goes on for much longer than an id can",
      "a-name-that-goes-on-for-much-l-1f2e3d4c",
    ],
  ])("%s", (name, id) => {
    expect(routineId(name, "1f2e3d4c")).toBe(id)
    expect(validateGateRoutine({ ...rentNote, id }).ok).toBe(true)
  })
})

describe("what is left to fill in", () => {
  const texts = (routine: GateRoutine, others: GateRoutine[] = []) =>
    gapsOf(routine, others).map(({ text }) => text)

  test("nothing in a routine the gate holds", () => {
    for (const routine of [
      BRIEF_ROUTINE,
      rentNote,
      plants,
      roundUp,
      everything,
    ])
      expect(gapsOf(routine, []), routine.name).toEqual([])
  })

  test("an empty one says each thing that is not there", () => {
    expect(gapsOf(startOf({}).routine, [])).toEqual([
      { place: { blank: "name" }, text: "Give it a name", missing: true },
      {
        place: { blank: "do", step: 0 },
        text: "Say what the to-do is",
        missing: true,
      },
    ])
  })

  test("each problem is where it is", () => {
    const [email] = rentNote.steps
    if (email?.do !== "email") throw new Error("the rent note is an email")
    const routine: GateRoutine = {
      ...rentNote,
      when: {
        type: "time",
        time: "09:00",
        repeat: { every: "month", day: 1, step: 2 },
        missed: "once",
      },
      steps: [
        { do: "todo", title: "Pay" },
        { ...email, to: ["Rowan"] },
        { ...email, body: "Due {due}" },
      ],
      ends: { type: "mail", people: { name: "Rowan", match: ["gmail.com"] } },
    }
    expect(gapsOf(routine, [])).toEqual([
      {
        place: { blank: "when" },
        text: "It needs a first date to count from",
      },
      { place: { blank: "do", step: 1 }, text: "Rowan is no mail address" },
      { place: { blank: "do", step: 2 }, text: "Eido can’t fill in {due}" },
      {
        place: { blank: "ends" },
        text: "Anyone can have an address at gmail.com, so name the whole address",
      },
    ])
  })

  test("the day a bill is due can only be said when a bill starts it", () => {
    const steps: GateRoutine["steps"] = [{ do: "todo", title: "Pay by {due}" }]
    expect(texts({ ...rentNote, steps })).toEqual(["Eido can’t fill in {due}"])
    expect(
      texts({
        ...rentNote,
        steps,
        when: { type: "bill", daysBefore: 3, time: "09:00" },
      })
    ).toEqual([])
  })

  test("only one routine makes the brief", () => {
    const again = { ...BRIEF_ROUTINE, id: "again", name: "Again" }
    expect(texts(again, [BRIEF_ROUTINE])).toEqual([
      "Two routines make the brief",
    ])
  })

  test("more than the gate takes is said, not cut", () => {
    const [email] = rentNote.steps
    if (email?.do !== "email") throw new Error("the rent note is an email")
    const to = Array.from(
      { length: 11 },
      (_, n) => `r${String(n)}@hill.example`
    )
    expect(texts({ ...rentNote, steps: [{ ...email, to }] })).toEqual([
      "This is too long",
    ])
    const people = { name: "Rowan Hill", match: [...to, ...to.slice(1)] }
    expect(gapsOf({ ...plants, ends: { type: "mail", people } }, [])).toEqual([
      { place: { blank: "ends" }, text: "This is too long" },
    ])
  })
})

describe("a drafted routine", () => {
  test("starts with an account to choose where the sentence names none", () => {
    const { routine, open } = startOf({
      routine: rentNote,
      needs: [{ what: "account", step: 0 }, { what: "ends" }],
    })
    expect(open).toEqual(["ends"])
    expect(gapsOf(routine, [], open).map(({ text }) => text)).toEqual([
      "Choose the account it goes from",
      "Check when it ends",
    ])
    // With one account there is nothing to choose, and among two none is guessed.
    expect(withAccount(routine, ACCOUNTS).steps).toEqual(rentNote.steps)
    expect(
      withAccount(routine, [
        ...ACCOUNTS,
        { connector: "proton-mail", label: "ada@proton.example" },
      ])
    ).toBe(routine)
  })

  test("a sentence that is no routine starts an empty one", () => {
    expect(startOf({}).routine).toMatchObject({ name: "", on: true })
  })
})

test("a routine is the same whatever the order of its fields, and no other is", () => {
  const { id, name, ...rest } = everything
  expect(same(everything, { ...rest, name, id })).toBe(true)
  expect(same(everything, { ...everything, on: false })).toBe(false)
  expect(same(everything, withEnds(everything, undefined))).toBe(false)
  expect(same(everything, swapSteps(everything, 0))).toBe(false)
})

describe("a change over a routine that changed elsewhere meanwhile", () => {
  const over = (routine: GateRoutine, now: GateRoutine) =>
    carriedOver({ from: rentNote, routine }, now)

  test("keeps each part the owner left alone as it is now", () => {
    const now: GateRoutine = {
      ...rentNote,
      name: "Rent",
      on: false,
      when: plants.when,
      steps: plants.steps,
      ends: { type: "runs", runs: 3 },
    }
    expect(over({ ...rentNote, alert: false }, now)).toEqual({
      from: now,
      routine: { ...now, alert: false },
    })
    expect(over(rentNote, now)).toEqual({ from: now, routine: now })
  })

  test("takes an end away on the side that did", () => {
    const ends = { type: "runs", runs: 3 } as const
    const from = { ...rentNote, ends }
    const quiet = { ...from, alert: false }
    expect(carriedOver({ from, routine: rentNote }, quiet).routine).toEqual({
      ...rentNote,
      alert: false,
    })
    expect(carriedOver({ from, routine: quiet }, rentNote).routine).toEqual({
      ...rentNote,
      alert: false,
    })
  })

  test("a part both changed is the owner's, and what it was is kept to say so", () => {
    const now = { ...rentNote, name: "Rent", alert: false }
    const mine = { ...rentNote, name: "Note to Rowan" }
    const once = over(mine, now)
    expect(once).toEqual({
      from: { ...now, name: rentNote.name },
      routine: { ...now, name: "Note to Rowan" },
    })
    expect(carriedOver(once, now)).toEqual(once)
    expect(withChange([plants, now], once)).toBeUndefined()
    // To the same is no difference.
    expect(withChange([plants, now], { from: rentNote, routine: now })).toEqual(
      [plants, now]
    )
  })

  test("one that is gone is not put back", () => {
    expect(
      withChange([plants], { from: rentNote, routine: rentNote })
    ).toBeUndefined()
  })
})

test("a routine keeps its place in the list, and a new one goes last", () => {
  const changed = { ...rentNote, alert: false }
  expect(withRoutine([plants, rentNote, roundUp], changed)).toEqual([
    plants,
    changed,
    roundUp,
  ])
  expect(withRoutine([plants], rentNote)).toEqual([plants, rentNote])
})

test("each date in a text is marked, and one nobody can fill in stands as it is", () => {
  expect(
    textPieces("Rent for {month}, by {next 5}. {name}", { date: "2027-01-01" })
  ).toEqual([
    { text: "Rent for " },
    { text: "January 2027", date: true },
    { text: ", by " },
    { text: "January 5, 2027", date: true },
    { text: ". " },
    { text: "{name}", date: true, wrong: true },
  ])
})

describe("runs", () => {
  const core = (id: string) => routineRuns.routines.find((one) => one.id === id)

  test("say what became of each change, oldest first", () => {
    expect(
      pastRuns(rentNote.id, core(rentNote.id), proposals).map(
        ({ slot, label, mark, late }) => [slot, label, mark, late]
      )
    ).toEqual([
      ["2026-10-01", "Sent", "so", true],
      ["2026-11-01", "Lapsed", "past", false],
      ["2026-12-01", "Sent", "so", false],
    ])
    expect(
      pastRuns(plants.id, core(plants.id), proposals).map(({ label }) => label)
    ).toEqual(["Left out", "Waits"])
    expect(
      pastRuns(roundUp.id, core(roundUp.id), proposals).map(
        ({ label }) => label
      )
    ).toEqual(["Done", "Did not run"])
  })

  test.each([
    [{ state: "approved" }, "On its way", "so"],
    [{ state: "failed" }, "Did not go through", "stopped"],
    [{ state: "rejected" }, "Turned down", "past"],
    [{ state: "rejected", reason: "lapsed_routine_changed" }, "Lapsed", "past"],
  ] as const)("%j reads %s", (over, label, mark) => {
    const changed: GateRoutineProposal[] = proposals.map((one) => ({
      ...one,
      ...over,
    }))
    expect(
      pastRuns(rentNote.id, core(rentNote.id), changed).at(-1)
    ).toMatchObject({ label, mark })
  })

  test("a run that goes on and one that found nothing say so", () => {
    const history = [
      {
        slot: "2026-12-18",
        at: "2026-12-18T21:00:04.000Z",
        state: "running" as const,
        steps: [],
      },
      {
        slot: "2026-12-11",
        at: "2026-12-11T21:00:04.000Z",
        state: "done" as const,
        steps: [{ do: "ask" as const, outcome: "nothing" as const }],
      },
    ]
    expect(
      pastRuns("x", { id: "x", runs: 2, history }, []).map(({ label }) => label)
    ).toEqual(["Nothing found", "Running"])
  })

  test("to come stop at the last one the routine has", () => {
    const at = (ends: GateRoutine["ends"], runs: number) =>
      comingRuns(withEnds(plants, ends), {
        timezone: NEW_YORK,
        now: ROUTINES_NOW,
        runs,
        count: 3,
      }).map((date) => date.toISOString())
    expect(at(undefined, 9)).toEqual([
      "2026-12-28T13:00:00.000Z",
      "2027-01-04T13:00:00.000Z",
      "2027-01-11T13:00:00.000Z",
    ])
    expect(at({ type: "runs", runs: 10 }, 9)).toHaveLength(1)
    expect(at({ type: "date", date: "2027-01-05" }, 0)).toHaveLength(2)
  })

  test("to come start with core's own next one, and a day that had one has no second", () => {
    const daily: GateRoutine = {
      ...plants,
      when: {
        type: "time",
        time: "18:00",
        repeat: { every: "week", days: [1, 2, 3, 4, 5, 6, 7], step: 1 },
        missed: "skip",
      },
    }
    const options = { timezone: NEW_YORK, now: ROUTINES_NOW, count: 2 }
    const dates = (over: Partial<Parameters<typeof comingRuns>[1]>) =>
      comingRuns(daily, { ...options, ...over }).map((at) => at.toISOString())
    const [today, tomorrow, after] = [24, 25, 26].map(
      (day) => `2026-12-${String(day)}T23:00:00.000Z`
    )
    expect(dates({})).toEqual([today, tomorrow])
    expect(dates({ next: tomorrow })).toEqual([tomorrow, after])
    expect(dates({ had: [{ slot: "2026-12-24" }] })).toEqual([tomorrow, after])
    // What core said a while ago can be past by now.
    expect(dates({ next: "2026-12-23T23:00:00.000Z" })).toEqual([
      today,
      tomorrow,
    ])
  })

  test("nothing but core knows when the next bill is due", () => {
    const bill: GateRoutine = {
      ...plants,
      when: { type: "bill", daysBefore: 3, time: "09:00" },
    }
    const options = { timezone: NEW_YORK, now: ROUTINES_NOW, count: 3 }
    expect(comingRuns(bill, options)).toEqual([])
    expect(
      comingRuns(bill, { ...options, next: "2027-01-02T14:00:00.000Z" })
    ).toEqual([new Date("2027-01-02T14:00:00.000Z")])
    expect(comingRuns(everything, options)).toEqual([])
  })

  test("stand in the list by what needs the owner most", () => {
    const since = "2026-09-01T12:00:00.000Z"
    const state = (routine: GateRoutine, from = since) =>
      standingOf(
        { routine, since: from, endsSince: from },
        core(routine.id),
        proposals
      ).state
    expect(state(plants)).toEqual({ is: "waits", count: 1 })
    expect(state({ ...plants, on: false })).toEqual({ is: "waits", count: 1 })
    expect(state({ ...roundUp, on: false })).toEqual({ is: "paused" })
    expect(state(roundUp)).toEqual({ is: "stopped" })
    // It was turned on again since, so what went wrong before is over.
    expect(state(roundUp, "2026-12-20T00:00:00.000Z")).toEqual({ is: "on" })
    expect(
      standingOf(
        { routine: rentNote, since, endsSince: since },
        { id: rentNote.id, runs: 3, ended: "runs", history: [] },
        []
      ).state
    ).toEqual({ is: "ended" })
  })
})

test("dates read as near or as far as they are, in the owner's time zone", () => {
  const next = (iso: string) =>
    nextInWords(new Date(iso), NEW_YORK, ROUTINES_NOW)
  expect(next("2026-12-24T21:00:00.000Z")).toBe("Today, 4:00 PM")
  expect(next("2026-12-25T04:59:00.000Z")).toBe("Today, 11:59 PM")
  expect(next("2026-12-25T05:00:00.000Z")).toBe("Tomorrow")
  expect(next("2027-01-01T14:00:00.000Z")).toBe("Jan 1")
  expect(shortDate("2027-12-01", "2026-12-24")).toBe("Dec 1, 2027")
})
