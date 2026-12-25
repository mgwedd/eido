import { describe, expect, test } from "vitest"
import type { GateRoutine, GateRoutineWhen } from "../generated/types"
import { validateGateRoutine, validateGateRoutineSlot } from "../index"
import { blanksProblem, fillBlanks } from "./blanks"
import {
  BRIEF_ROUTINE,
  FIRST_ROUTINES,
  MOST_DAYS_BEFORE,
  fromPeople,
  routineProblem,
  routinesProblem,
} from "./model"
import { datesOnEarth } from "../local-time"
import {
  dueEverywhere,
  endedBy,
  lastRun,
  nextRun,
  parseSlot,
  routineSlot,
  runsOn,
} from "./schedule"
import {
  endsInWords,
  ordinal,
  routineSentence,
  stepInWords,
  whenInWords,
} from "./words"

const NEW_YORK = "America/New_York"

type TimeWhen = Extract<GateRoutineWhen, { type: "time" }>

const monthly = (day: number, more: Partial<TimeWhen> = {}, step = 1) =>
  ({
    type: "time",
    time: "09:00",
    repeat: { every: "month", day, step },
    missed: "once",
    ...more,
  }) satisfies TimeWhen

const weekly = (days: number[], more: Partial<TimeWhen> = {}, step = 1) =>
  ({
    type: "time",
    time: "09:00",
    repeat: { every: "week", days, step },
    missed: "once",
    ...more,
  }) satisfies TimeWhen

const note: GateRoutine = {
  id: "landlord-note",
  name: "Note to the landlord",
  on: true,
  when: monthly(1),
  steps: [
    {
      do: "email",
      account: "gmail",
      to: ["rowan@hill.example"],
      subject: "Rent for {month}",
      body: "Hello Rowan,\n\nThe rent for {month} goes out on {next 5}.",
    },
  ],
  alert: true,
}

const dates = (when: TimeWhen, from: string, count: number): string[] => {
  const found: string[] = []
  let now = new Date(`${from}T00:00:00Z`)
  while (found.length < count) {
    const run = nextRun(when, "Etc/UTC", now)
    if (run === undefined) break
    found.push(run.date)
    now = run.at
  }
  return found
}

describe("the days a routine runs on", () => {
  test("a day a month does not have is that month's last day", () => {
    expect(dates(monthly(31), "2027-01-15", 4)).toEqual([
      "2027-01-31",
      "2027-02-28",
      "2027-03-31",
      "2027-04-30",
    ])
    expect(dates(monthly(29), "2028-02-01", 1)).toEqual(["2028-02-29"])
  })

  test("every third month and every other week count from the first date", () => {
    expect(
      dates(monthly(28, { from: "2027-02-28" }, 3), "2026-12-24", 3)
    ).toEqual(["2027-02-28", "2027-05-28", "2027-08-28"])
    // 2027-01-06 is a Wednesday; the Monday of its week is already past.
    expect(
      dates(weekly([1, 5], { from: "2027-01-06" }, 2), "2026-12-24", 4)
    ).toEqual(["2027-01-08", "2027-01-18", "2027-01-22", "2027-02-01"])
  })

  test("once a year still finds its next date", () => {
    expect(
      dates(monthly(15, { from: "2027-04-15" }, 12), "2027-04-16", 1)
    ).toEqual(["2028-04-15"])
  })

  test("nothing runs before the first date", () => {
    expect(
      runsOn(weekly([1, 2, 3], { from: "2027-01-06" }), "2027-01-05")
    ).toBe(false)
  })
})

describe("the clock", () => {
  const daily = (time: string) => weekly([1, 2, 3, 4, 5, 6, 7], { time })

  test("a time the clocks skip runs once, right after the gap", () => {
    // New York goes from 2:00 to 3:00 AM on March 14, 2027.
    const run = nextRun(
      daily("02:30"),
      NEW_YORK,
      new Date("2027-03-14T05:00:00Z")
    )
    expect(run).toEqual({
      date: "2027-03-14",
      at: new Date("2027-03-14T07:00:00Z"),
    })
    expect(
      nextRun(daily("02:30"), NEW_YORK, new Date("2027-03-14T07:00:00Z"))
    ).toEqual({ date: "2027-03-15", at: new Date("2027-03-15T06:30:00Z") })
  })

  test("a time the clocks show twice runs at the first of the two", () => {
    // New York goes from 2:00 back to 1:00 AM on November 7, 2027.
    const run = nextRun(
      daily("01:30"),
      NEW_YORK,
      new Date("2027-11-07T04:00:00Z")
    )
    expect(run?.at).toEqual(new Date("2027-11-07T05:30:00Z"))
    expect(
      nextRun(daily("01:30"), NEW_YORK, new Date("2027-11-07T05:30:00Z"))?.date
    ).toBe("2027-11-08")
  })

  test("nine in the morning stays nine in the morning across the change", () => {
    const at = (now: string) =>
      nextRun(daily("09:00"), NEW_YORK, new Date(now))?.at.toISOString()
    expect(at("2027-03-13T00:00:00Z")).toBe("2027-03-13T14:00:00.000Z")
    expect(at("2027-03-14T00:00:00Z")).toBe("2027-03-14T13:00:00.000Z")
  })

  test("zones half an hour off, and one that skips a whole date", () => {
    expect(
      nextRun(daily("09:00"), "Asia/Kolkata", new Date("2027-01-01T00:00:00Z"))
        ?.at
    ).toEqual(new Date("2027-01-01T03:30:00Z"))
    // Samoa had no December 30, 2011: the run on that date falls to the start of the next.
    expect(
      nextRun(daily("09:00"), "Pacific/Apia", new Date("2011-12-29T20:00:00Z"))
        ?.at
    ).toEqual(new Date("2011-12-30T10:00:00Z"))
  })
})

describe("the run whose time has come", () => {
  const since = new Date("2027-01-01T00:00:00Z")

  test("is the last one only, however many were missed", () => {
    expect(
      lastRun(monthly(1), NEW_YORK, new Date("2027-04-20T12:00:00Z"), since)
        ?.date
    ).toBe("2027-04-01")
  })

  test("is none before its time or from before the routine was turned on", () => {
    const now = new Date("2027-02-01T13:59:00Z")
    expect(
      lastRun(monthly(1), NEW_YORK, now, new Date("2027-01-02T00:00:00Z"))
    ).toBe(undefined)
    // Turned on at 9:30 on the 1st, half an hour too late for that day.
    expect(
      lastRun(
        monthly(1),
        NEW_YORK,
        new Date("2027-02-01T20:00:00Z"),
        new Date("2027-02-01T14:30:00Z")
      )
    ).toBe(undefined)
  })

  test("a yearly run missed for eleven months is still found", () => {
    expect(
      lastRun(
        monthly(1, { from: "2027-01-01" }, 12),
        NEW_YORK,
        new Date("2027-12-20T12:00:00Z"),
        new Date("2026-12-24T00:00:00Z")
      )?.date
    ).toBe("2027-01-01")
  })

  test("is no later than the last date there is", () => {
    const now = new Date("2027-04-20T12:00:00Z")
    const last = (until: string) =>
      lastRun(monthly(1), NEW_YORK, now, since, until)?.date
    expect(last("2027-03-01")).toBe("2027-03-01")
    expect(last("2027-02-28")).toBe("2027-02-01")
    expect(last("2028-01-01")).toBe("2027-04-01")
    expect(last("2026-12-31")).toBe(undefined)
    expect(dueEverywhere(monthly(1), now, "2027-03-31")).toBe("2027-03-01")
  })
})

test("a routine ends after its last date or its last run", () => {
  const on = { ends: { type: "date", date: "2027-03-01" } } as const
  expect(endedBy(on, { date: "2027-03-01", runs: 99 })).toBe(undefined)
  expect(endedBy(on, { date: "2027-03-02", runs: 0 })).toBe("date")
  const thrice = { ends: { type: "runs", runs: 3 } } as const
  expect(endedBy(thrice, { date: "2027-03-02", runs: 2 })).toBe(undefined)
  expect(endedBy(thrice, { date: "2027-03-02", runs: 3 })).toBe("runs")
  expect(endedBy({}, { date: "2099-01-01", runs: 1e6 })).toBe(undefined)
})

test("the dates it is now somewhere on earth", () => {
  expect(datesOnEarth(new Date("2027-02-01T11:59:00Z"))).toEqual({
    earliest: "2027-01-31",
    latest: "2027-02-02",
  })
  expect(datesOnEarth(new Date("2027-02-01T09:59:00Z")).latest).toBe(
    "2027-02-01"
  )
  expect(datesOnEarth(new Date("2027-02-01T12:00:00Z")).earliest).toBe(
    "2027-02-01"
  )
})

test("a time that has come everywhere on earth has come at UTC-12", () => {
  const daily = weekly([1, 2, 3, 4, 5, 6, 7])
  // 9:00 on February 2 at UTC-12.
  expect(dueEverywhere(daily, new Date("2027-02-02T20:59:00Z"))).toBe(
    "2027-02-01"
  )
  expect(dueEverywhere(daily, new Date("2027-02-02T21:00:00Z"))).toBe(
    "2027-02-02"
  )
  expect(
    dueEverywhere(
      weekly([1], { from: "2027-03-01" }),
      new Date("2027-02-02T21:00:00Z")
    )
  ).toBe(undefined)
})

test("a slot says what started the run and passes its schema", () => {
  const sha = "a".repeat(64)
  for (const [slot, parsed] of [
    ["2027-02-01", { type: "time", date: "2027-02-01" }],
    [routineSlot.mail(sha), { type: "mail", sha256: sha }],
    [
      routineSlot.bill(12, "2027-02-03"),
      { type: "bill", obligation: "12", due: "2027-02-03" },
    ],
  ] as const) {
    expect(validateGateRoutineSlot(slot).ok).toBe(true)
    expect(parseSlot(slot)).toEqual(parsed)
  }
  // One bill has one name, so a second one cannot start a second run.
  for (const slot of ["mail:../../x", "bill:012:2027-02-03"])
    expect(validateGateRoutineSlot(slot).ok).toBe(false)
})

describe("blanks", () => {
  const fill = (text: string) => fillBlanks(text, { date: "2027-12-28" })

  test("stand for dates worked out from the date of the run", () => {
    expect(fill("{date}")).toBe("December 28, 2027")
    expect(fill("{date+5}")).toBe("January 2, 2028")
    expect(fill("{next 2}")).toBe("January 2, 2028")
    expect(fill("{next 30}")).toBe("December 30, 2027")
    expect(fill("{next 28}")).toBe("January 28, 2028")
    expect(fill("{month}, then {next month}")).toBe(
      "December 2027, then January 2028"
    )
    expect(fillBlanks("{next 31}", { date: "2027-01-31" })).toBe(
      "February 28, 2027"
    )
    expect(fillBlanks("{due}", { date: "2027-01-01", due: "2027-01-09" })).toBe(
      "January 9, 2027"
    )
  })

  test("one that eido does not know is refused, and so is a due date without a bill", () => {
    for (const text of ["{amount}", "{next 32}", "{next 0}", "{date+0}", "{}"])
      expect(blanksProblem(text, true)).toBe(`eido can’t fill in ${text}`)
    expect(blanksProblem("{due}", false)).toBe("eido can’t fill in {due}")
    expect(blanksProblem("{due} and {date}", true)).toBe(undefined)
    expect(() => fill("{due}")).toThrow(RangeError)
  })
})

describe("whose mail a routine listens for", () => {
  const HOW =
    "write whose mail it is as a bare address such as name@example.com, or a domain, in plain small letters"
  const problems = (entry: string) => {
    const people = { name: "Rowan", match: ["rowan@hill.example", entry] }
    return [
      routineProblem({
        ...note,
        when: { type: "mail", answers: false, people },
      }),
      routineProblem({ ...note, ends: { type: "mail", people } }),
    ]
  }

  test.each([
    "ada@lake.example",
    "ada.lake+rent@mail.lake.example",
    "o'neil_{1}@lake.example",
    "lake.example",
    "mail.lake.co.uk",
    "rowan.github.io",
  ])("%s is one address or domain", (entry) => {
    expect(problems(entry)).toEqual([undefined, undefined])
  })

  test.each([
    ["a name beside the address", "Ada <ada@lake.example>"],
    ["angle brackets", "<ada@lake.example>"],
    ["capitals", "Ada@Lake.example"],
    ["a capital in a domain", "Lake.example"],
    ["an @ before a domain", "@lake.example"],
    ["spaces", " ada@lake.example"],
    ["a space inside", "ada @lake.example"],
    ["a dot at the end", "ada@lake.example."],
    ["a character nobody sees", "ada\u200B@lake.example"],
    ["a wide letter", "\uFF41da@lake.example"],
    ["a letter of another alphabet", "\u0430da@lake.example"],
    ["a domain in another alphabet", "ada@l\u0430ke.example"],
    ["two addresses", "bo@hill.example,ada@lake.example"],
    ["a quoted name with an address in it", '"bo@hill.example"@lake.example'],
    ["an ending no domain has", "ada@lake.exa-mple"],
  ])("%s is not one, and is not repeated", (_what, entry) => {
    expect(problems(entry)).toEqual([HOW, HOW])
  })

  test.each([
    "gmail.com",
    "co.uk",
    "com.au",
    "co.nz",
    "github.io",
    "xn--lke-0na.example",
  ])("%s is a domain that anyone can be at", (entry) => {
    const problem = `anyone can have an address at ${entry}, so name the whole address`
    expect(problems(entry)).toEqual([problem, problem])
  })

  test("text that is neither is named", () => {
    expect(problems("my landlord")).toEqual([
      "my landlord is no mail address or domain",
      "my landlord is no mail address or domain",
    ])
    expect(problems("my\u200B landlord")).toEqual([HOW, HOW])
  })
})

describe("what the owner can save", () => {
  const withWhen = (when: GateRoutineWhen): GateRoutine => ({ ...note, when })

  test("the brief that every eido starts with, and a plain routine", () => {
    expect(validateGateRoutine(BRIEF_ROUTINE).ok).toBe(true)
    expect(validateGateRoutine(note).ok).toBe(true)
    expect(routinesProblem([...FIRST_ROUTINES, note])).toBe(undefined)
  })

  test("a bill at most as many days before as the constant says", () => {
    const before = (daysBefore: number) =>
      validateGateRoutine(withWhen({ type: "bill", daysBefore, time: "09:00" }))
        .ok
    expect(before(MOST_DAYS_BEFORE)).toBe(true)
    expect(before(MOST_DAYS_BEFORE + 1)).toBe(false)
  })

  test.each<[string, GateRoutine, string]>([
    [
      "a step above one with nothing to count from",
      withWhen(monthly(1, {}, 3)),
      "it needs a first date to count from",
    ],
    [
      "a first date that is none",
      withWhen(monthly(1, { from: "2027-02-30" })),
      "2027-02-30 is no date",
    ],
    ["a day twice", withWhen(weekly([1, 1])), "a day is there twice"],
    [
      "mail from nobody in particular",
      withWhen({ type: "mail", answers: false }),
      "say whose mail it listens for, or that it answers yours",
    ],
    [
      "everyone at a mail provider",
      withWhen({
        type: "mail",
        answers: false,
        people: { name: "Rowan", match: ["gmail.com"] },
      }),
      "anyone can have an address at gmail.com, so name the whole address",
    ],
    [
      "a phone number for mail",
      withWhen({
        type: "mail",
        answers: false,
        people: { name: "Rowan", match: ["+1 555 010 0000"] },
      }),
      "+1 555 010 0000 is no mail address or domain",
    ],
    [
      "a last date that is none",
      { ...note, ends: { type: "date", date: "2027-13-01" } },
      "2027-13-01 is no date",
    ],
    [
      "ending on mail from everyone at a provider",
      {
        ...note,
        ends: { type: "mail", people: { name: "R", match: ["gmail.com"] } },
      },
      "anyone can have an address at gmail.com, so name the whole address",
    ],
    [
      "a blank nobody can fill in",
      { ...note, steps: [{ do: "todo", title: "Pay {who}" }] },
      "eido can’t fill in {who}",
    ],
    [
      "an email to someone eido has no address of",
      {
        ...note,
        steps: [
          {
            do: "email",
            account: "gmail",
            to: ["rowan@hill.example"],
            cc: ["my landlord"],
            subject: "Rent",
            body: "Hello",
          },
        ],
      },
      "my landlord is no mail address",
    ],
    [
      "a brief that waits for mail",
      {
        ...BRIEF_ROUTINE,
        when: { type: "mail", answers: true },
      },
      "the brief needs a time",
    ],
    [
      "a brief made twice",
      { ...BRIEF_ROUTINE, steps: [{ do: "brief" }, { do: "brief" }] },
      "it makes the brief twice",
    ],
  ])("not %s", (_what, routine, problem) => {
    expect(routineProblem(routine)).toBe(problem)
    expect(routinesProblem([routine])).toBe(`${routine.name}: ${problem}`)
  })

  test("not two with one id, nor two that make the brief", () => {
    expect(routinesProblem([note, note])).toBe("two routines have one id")
    expect(
      routinesProblem([BRIEF_ROUTINE, { ...BRIEF_ROUTINE, id: "second" }])
    ).toBe("two routines make the brief")
  })
})

test("mail is matched by address and domain, as the access rules match it", () => {
  const people = { name: "Hill", match: ["hill.example", "ada@lake.example"] }
  const from = (address: string) => fromPeople(people, { addresses: [address] })
  expect(from("Rowan <rowan@hill.example>")).toBe(true)
  expect(from("office@mail.hill.example")).toBe(true)
  expect(from("Ada@Lake.example")).toBe(true)
  expect(from("bo@lake.example")).toBe(false)
  expect(from("rowan@nothill.example")).toBe(false)
  expect(from('"rowan@hill.example" <x@evil.example>')).toBe(false)
  // A tag makes it another address, while a domain covers every address at it.
  expect(from("ada+news@lake.example")).toBe(false)
  expect(from("rowan+news@hill.example")).toBe(true)
  expect(fromPeople(people, {})).toBe(false)
  // A list may hold a domain that a later eido knows to be everybody's.
  const shared = { name: "Bo", match: ["groups.io", "bo@lake.example"] }
  expect(fromPeople(shared, { addresses: ["bo@groups.io"] })).toBe(false)
  expect(fromPeople(shared, { addresses: ["bo@lake.example"] })).toBe(true)
})

describe("the words", () => {
  test.each<[string, GateRoutineWhen]>([
    ["every day at 7:00 AM", BRIEF_ROUTINE.when],
    ["on weekdays at 12:00 PM", weekly([5, 4, 3, 2, 1], { time: "12:00" })],
    ["on Mondays, Wednesdays and Fridays at 9:00 AM", weekly([5, 1, 3])],
    [
      "on Mondays, every other week at 12:05 AM",
      weekly([1], { time: "00:05" }, 2),
    ],
    [
      "every day of every 3rd week at 9:00 AM",
      weekly([1, 2, 3, 4, 5, 6, 7], {}, 3),
    ],
    ["on the 1st of every month at 9:00 AM", monthly(1)],
    ["on the last day of every other month at 9:00 AM", monthly(31, {}, 2)],
    ["on the 22nd of every 3rd month at 9:00 AM", monthly(22, {}, 3)],
    ["on the 15th of one month a year at 9:00 AM", monthly(15, {}, 12)],
    ["when someone answers a mail of mine", { type: "mail", answers: true }],
    [
      "when mail from Rowan Hill arrives",
      {
        type: "mail",
        answers: false,
        people: { name: "Rowan Hill", match: ["rowan@hill.example"] },
      },
    ],
    [
      "when Rowan Hill answers a mail of mine",
      {
        type: "mail",
        answers: true,
        people: { name: "Rowan Hill", match: ["rowan@hill.example"] },
      },
    ],
    [
      "3 days before a bill is due, at 8:00 AM",
      { type: "bill", daysBefore: 3, time: "08:00" },
    ],
    [
      "on the day a bill is due, at 8:00 AM",
      { type: "bill", daysBefore: 0, time: "08:00" },
    ],
  ])("%s", (words, when) => {
    expect(whenInWords(when)).toBe(words)
  })

  test("a routine is one sentence", () => {
    const text = (routine: GateRoutine) =>
      routineSentence(routine)
        .map((part) => part.text)
        .join("")
    expect(text(note)).toBe(
      "On the 1st of every month at 9:00 AM, prepare an email to rowan@hill.example, then alert me, until I stop it."
    )
    expect(
      text({
        ...BRIEF_ROUTINE,
        steps: [
          { do: "brief" },
          { do: "ask", question: "What came in about  the roof?" },
          { do: "write", request: "a note to Ada" },
        ],
        ends: { type: "runs", runs: 4 },
      })
    ).toBe(
      "Every day at 7:00 AM, make my morning brief, look up “What came in about the roof?” and write what I asked for: “a note to Ada”, then show it quietly, 4 times."
    )
  })

  test("a long text is cut and more recipients are counted", () => {
    expect(stepInWords({ do: "todo", title: "x".repeat(200) })).toBe(
      `add the to-do “${"x".repeat(79)}…”`
    )
    expect(
      stepInWords({
        do: "email",
        account: "gmail",
        to: ["a@b.example", "c@b.example"],
        cc: ["d@b.example"],
        subject: "s",
        body: "b",
      })
    ).toBe("prepare an email to a@b.example and 2 more")
  })

  test("how it ends", () => {
    expect(endsInWords({ type: "date", date: "2028-03-01" })).toBe(
      "until March 1, 2028"
    )
    expect(endsInWords({ type: "runs", runs: 1 })).toBe("once")
    expect(
      endsInWords({ type: "mail", people: { name: "Ada", match: ["a@b.ch"] } })
    ).toBe("until mail from Ada arrives")
    expect([1, 2, 3, 4, 11, 12, 13, 21, 111].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "111th",
    ])
  })
})
