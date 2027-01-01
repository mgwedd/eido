import {
  ACCESS_HIDES,
  ASSISTANT_SURFACES,
  datesShown,
  REVIEWED_MANIFESTS,
  seeZone,
  validateConnectorManifest,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessHide,
  GateAccessRules,
  Intent,
} from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { decideItem, NOBODY } from "../decisions/places"
import type { GateRequest, Reply } from "../http"
import { propose } from "../intents"
import { sample, setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ArgumentError } from "./args"
import { ADA, choice, emailRules, hearing } from "./replies.test-support"
import type { CoreReply } from "./replies.test-support"
import {
  ALL_OPEN,
  contextOf,
  dice,
  oddRules,
  RULES,
} from "./rules.test-support"
import { datesIn, leastIn } from "./shown"
import { offeredTools } from "./tools"

// What the owner hides from a party is not to be found by asking (ADR 0023). Things and Calendar are
// played here as they answer: lists by day, in the order of the days. Then one hidden thing is
// changed, and every answer to every call, one after the other, has to stay the same.

const DAY = 86_400_000
/** A Wednesday, so that a week has days before it and after it. */
const NOW = Date.parse("2026-12-16T10:30:00.000Z")
const at = (days: number, hours = 0): string =>
  new Date(NOW + days * DAY + hours * 3_600_000).toISOString()
const day = (days: number): string => at(days).slice(0, 10)

type Todo = {
  id: string
  name: string
  notes: string
  tags: string[]
  project: string | null
  dueDate: string | null
  activationDate: string | null
}
type Event = {
  id: string
  title: string
  start: string
  end: string
  allDay: boolean
  location: string | null
  notes: string | null
  recurring: boolean
  hasAttendees: boolean
}
type World = {
  todos: Todo[]
  projects: {
    id: string
    name: string
    area: string | null
    dueDate: string | null
  }[]
  /** What the calendar and the reminder list are called. */
  calendar: string
  events: Event[]
  reminders: { id: string; title: string; due: string | null }[]
  /** What eido itself waits for the owner's yes on. */
  waiting: Intent["kind"][]
}

const todo = (id: string, name: string, extra: Partial<Todo> = {}): Todo => ({
  id,
  name,
  notes: "Ask at the desk",
  tags: ["errand"],
  project: null,
  dueDate: null,
  activationDate: null,
  ...extra,
})
const event = (id: string, title: string, from: number): Event => ({
  id,
  title,
  start: at(from),
  end: at(from, 1),
  allDay: false,
  location: "Greenhouse 2",
  notes: "Bring gloves",
  recurring: false,
  hasAttendees: false,
})

/** Two days of one repeating event, whose ids say when each starts, as the Helper gives them. */
const repeating = (...days: number[]): Event[] =>
  days.map((from) => ({
    ...event(`recurrence:AB12:${at(from)}`, "Turn the beds", from),
    recurring: true,
  }))

const WORLD: World = {
  todos: [
    todo("t2", "Buy twine", { dueDate: day(2), activationDate: day(0) }),
    todo("t1", "Mend the shed roof", {
      dueDate: day(4),
      activationDate: day(3),
      project: "Garden",
    }),
    todo("t3", "Order seeds", { dueDate: day(6), activationDate: day(5) }),
    todo("t4", "Sharpen the shears"),
  ],
  projects: [
    { id: "p2", name: "Kitchen", area: null, dueDate: day(9) },
    { id: "p1", name: "Garden", area: "Home", dueDate: day(12) },
  ],
  calendar: "Plots",
  events: [
    event("e2", "Open day", 1),
    event("e1", "Meet about the plot", 2),
    event("e3", "Water the beds", 3),
    ...repeating(4, 11),
  ],
  reminders: [
    { id: "r2", title: "Close the vents", due: at(1) },
    { id: "r1", title: "Turn the compost", due: at(2) },
    { id: "r3", title: "Feed the worms", due: at(3) },
  ],
  waiting: ["things.add_todo"],
}

/** The Mac's own apps over a world, each list in the order that tells the most. */
function dataPlane(world: World, now: number) {
  const today = new Date(now).toISOString().slice(0, 10)
  const item = (one: Todo) => ({
    status: "open",
    area: null,
    modificationDate: null,
    creationDate: null,
    ...one,
  })
  const byDay = [...world.todos].sort((a, b) =>
    (a.activationDate ?? "9").localeCompare(b.activationDate ?? "9")
  )
  const lists: Record<string, Todo[]> = {
    Today: byDay.filter((one) => (one.activationDate ?? "9") <= today),
    Upcoming: byDay.filter((one) => (one.activationDate ?? "") > today),
    Anytime: byDay.filter((one) => (one.activationDate ?? "") <= today),
  }
  const read = (path: string, query: URLSearchParams): unknown => {
    const list = /^\/things\/lists\/(.+)$/.exec(path)?.[1]
    if (list === "deadline") {
      const last = new Date(now + Number(query.get("daysAhead")) * DAY)
      const until = last.toISOString().slice(0, 10)
      return {
        items: world.todos
          .filter(({ dueDate }) => dueDate !== null && dueDate <= until)
          .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)))
          .map(item),
      }
    }
    if (list !== undefined) return { items: (lists[list] ?? []).map(item) }
    const id = /^\/things\/items\/(.+)$/.exec(path)?.[1]
    if (id !== undefined) {
      const found = world.todos.find((one) => one.id === id)
      return found === undefined ? undefined : item(found)
    }
    switch (path) {
      case "/things/projects":
        return {
          projects: world.projects.map((project) => ({
            status: "open",
            headings: [],
            notes: "",
            tags: [],
            activationDate: null,
            todoCount: world.todos.filter((one) => one.project === project.name)
              .length,
            ...project,
          })),
        }
      case "/things/areas":
        return { areas: [{ id: "a1", name: "Home" }] }
      case "/things/tags":
        return { tags: ["errand"] }
      case "/apple/calendars":
        return {
          calendars: [{ id: "c1", title: world.calendar, writable: true }],
        }
      case "/apple/events":
        return {
          events: world.events
            .filter(
              ({ start, end }) =>
                start < String(query.get("end")) &&
                end > String(query.get("start"))
            )
            .sort((a, b) => a.start.localeCompare(b.start))
            .map((one) => ({ calendarId: "c1", modifiedAt: at(-1), ...one })),
        }
      case "/apple/reminder-lists":
        return { calendars: [{ id: "l1", title: "Chores", writable: true }] }
      case "/apple/reminders":
        return {
          reminders: [...world.reminders]
            .sort((a, b) => String(a.due).localeCompare(String(b.due)))
            .map((one) => ({
              listId: "l1",
              notes: null,
              completed: false,
              completedAt: null,
              modifiedAt: at(-1),
              ...one,
            })),
        }
    }
    return undefined
  }
  return ({ path, query }: GateRequest): Reply => {
    const body = read(path, query)
    return body === undefined
      ? { status: 404, body: { code: "not_found", message: "no such item" } }
      : { status: 200, body }
  }
}

/** When the event starts and ends, and a day it is moved to below. */
const [STARTS, ENDS, LATER] = [at(2), at(2, 1), at(8)]

/** In this order: one that leaves things as they are comes before guesses at what they are. */
const CALLS: Readonly<Record<string, Record<string, unknown>[]>> = {
  things_list: ["Today", "Inbox", "Upcoming", "Anytime", "Someday"].map(
    (list) => ({ list })
  ),
  things_due: [1, 2, 3, 4, 5, 7, 14, 29, 30].map((days) => ({ days })),
  things_todo: ["t1", "t2", "p1", "gone"].map((id) => ({ id })),
  things_projects: [{}],
  things_areas_tags: [{}],
  calendar_busy: [1, 3, 14].map((days) => ({ days })),
  calendar_events: [1, 2, 3, 4, 13, 14].map((days) => ({ days })),
  calendar_list: [{}],
  reminders_list: [{}],
  approvals_waiting: [{}],
  propose_things_todo: [
    { title: "Rake", project: "p1" },
    { title: "Rake", project: "gone" },
  ],
  propose_things_schedule: [
    { id: "t1", when: day(3) },
    { id: "gone", when: day(3) },
  ],
  propose_things_complete: [{ id: "t1" }],
  propose_things_cancel: [{ id: "t1" }],
  propose_things_update: [
    { id: "t1", deadline: day(4) },
    { id: "t1", title: "Mend the shed roof" },
    { id: "t1", tags: ["errand"] },
    { id: "t1", notes: "Ask at the desk" },
    { id: "t2", project: "p1" },
  ],
  propose_reminder: [{ listId: "l1", title: "Rake" }],
  propose_reminder_complete: ["r1", "gone"].map((id) => ({ id })),
  propose_calendar_event_update: [
    {},
    { location: "Shed" },
    { title: "Meet about the plot" },
    { location: "Greenhouse 2" },
    { allDay: true },
    ...[STARTS, ENDS, LATER].flatMap((time) => [
      { start: time },
      { end: time },
    ]),
    { start: STARTS, end: ENDS },
    { start: STARTS, end: ENDS, location: "Shed" },
    { start: LATER, end: at(8, 2) },
    { start: ENDS, end: STARTS },
  ].map((change) => ({ id: "e1", calendarId: "c1", ...change })),
}

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

function made(rules: GateAccessRules): Setup {
  const s = setup(
    ["things", APPLE_CONNECTOR].map((name) => {
      const checked = validateConnectorManifest(
        structuredClone(REVIEWED_MANIFESTS[name])
      )
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value
    })
  )
  current = s
  signedAccess(s.db, rules)
  return s
}

/**
 * Every answer to every call on offer, with each id eido makes up named by when it was first given. What it
 * proposes is rolled back, so the next world starts from the same place.
 */
async function answers(
  s: Setup,
  rules: GateAccessRules,
  world: World,
  { now = NOW, area }: { now?: number; area?: AccessArea } = {}
): Promise<string[]> {
  const context = contextOf(s, {
    access: () => ({ layers: [rules] }),
    dataPlane: dataPlane(world, now),
    now: () => now,
  })
  const found: string[] = []
  const names = new Map<string, string>()
  s.db.exec("BEGIN")
  try {
    for (const kind of world.waiting)
      propose(s.db, s.policy, {
        intent: sample(kind),
        origin: "reactive",
        waits: true,
      })
    for (const { tool } of offeredTools(s.db, ASSISTANT_SURFACES, context)) {
      if (area !== undefined && tool.areas !== "status")
        if (!tool.areas.includes(area)) continue
      for (const args of CALLS[tool.name] ?? []) {
        const answer = await tool.run(args, context).catch((error: unknown) => {
          if (error instanceof ArgumentError) return error.message
          throw error
        })
        const text = JSON.stringify(answer).replace(
          /[0-9a-f]{8}-[0-9a-f-]{27}|repeats-[0-9a-f]{32}/g,
          (id) => {
            const name = names.get(id) ?? `made up ${String(names.size + 1)}`
            names.set(id, name)
            return name
          }
        )
        // When a proposal was made is the clock's to say, not the world's.
        found.push(
          `${tool.name} ${JSON.stringify(args)}: ${text.replace(/("oldestAt":)"[^"]*"/, "$1at")}`
        )
      }
    }
  } finally {
    s.db.exec("ROLLBACK")
  }
  return found
}

type Level = Pick<ReturnType<typeof decideItem>, "see" | "hide">
const change = <T extends { id: string }>(
  items: readonly T[],
  id: string,
  to: Partial<T> | undefined
): T[] =>
  items.flatMap((one) =>
    one.id !== id ? [one] : to === undefined ? [] : [{ ...one, ...to }]
  )

/** Whether a line closes the thing itself, and so all that is kept there. */
const closing =
  (id: string): (typeof CHANGES)[number][3] =>
  (_, { lines }) =>
    lines.some(({ thing, see }) => thing.endsWith(`:${id}`) && see === 0)
const ONCE = WORLD.events.filter(({ recurring }) => !recurring)
const REPEATS = `recurrence:AB12:${at(4)}`

/** One thing changed in the world, and when the rules hide that thing. */
const CHANGES: [
  string,
  "todos" | "calendar",
  string,
  (level: Level, rules: GateAccessRules) => boolean,
  Partial<World>,
][] = [
  ...[-1, 0, 1, 9].map((days): (typeof CHANGES)[number] => [
    `when a to-do starts and is due, ${String(days)} days from now`,
    "todos",
    "t1",
    (level) => !datesShown(level),
    {
      todos: change(WORLD.todos, "t1", {
        dueDate: day(days),
        activationDate: day(days),
      }),
    },
  ]),
  [
    "the title of a to-do",
    "todos",
    "t1",
    ({ see }) => see <= 20,
    { todos: change(WORLD.todos, "t1", { name: "Paint the fence" }) },
  ],
  [
    "the tags and the project of a to-do",
    "todos",
    "t1",
    // Where it goes says what holds for it, so nothing may hold for one place alone.
    ({ see }, { lines }) =>
      see <= 20 && !lines.some(({ thing }) => /^item:todos:[ap]/.test(thing)),
    { todos: change(WORLD.todos, "t1", { tags: [], project: "Kitchen" }) },
  ],
  [
    "the notes of a to-do",
    "todos",
    "t1",
    ({ see }) => see < 96,
    { todos: change(WORLD.todos, "t1", { notes: "" }) },
  ],
  [
    "whether a to-do is there",
    "todos",
    "t1",
    ({ see }) => see === 0,
    { todos: change(WORLD.todos, "t1", undefined) },
  ],
  [
    "the name of a project",
    "todos",
    "p1",
    ({ see }) => see <= 20,
    {
      projects: change(WORLD.projects, "p1", { name: "Allotment" }),
      todos: change(WORLD.todos, "t1", { project: "Allotment" }),
    },
  ],
  ...(["p1", "a1"] as const).flatMap((id): (typeof CHANGES)[number][] => [
    [
      "the title and the days of a to-do that is kept there",
      "todos",
      id,
      closing(id),
      {
        todos: change(WORLD.todos, "t1", {
          name: "Paint the fence",
          dueDate: day(1),
          activationDate: day(-1),
        }),
      },
    ],
    [
      "whether a to-do is kept there",
      "todos",
      id,
      closing(id),
      { todos: change(WORLD.todos, "t1", undefined) },
    ],
  ]),
  [
    "whether a project is kept there",
    "todos",
    "a1",
    closing("a1"),
    {
      projects: change(WORLD.projects, "p1", undefined),
      todos: change(WORLD.todos, "t1", undefined),
    },
  ],
  [
    "whether a reminder is kept there",
    "todos",
    "l1",
    closing("l1"),
    { reminders: [] },
  ],
  [
    "whether an event is kept there",
    "calendar",
    "c1",
    closing("c1"),
    { events: change(WORLD.events, "e1", undefined) },
  ],
  [
    "whether another day of a repeating event is there",
    "calendar",
    REPEATS,
    ({ see }) => see === 0,
    { events: [...ONCE, ...repeating(4)] },
  ],
  [
    "when a reminder is due",
    "todos",
    "r1",
    (level) => !datesShown(level),
    { reminders: change(WORLD.reminders, "r1", { due: at(12) }) },
  ],
  [
    "whether a reminder is there",
    "todos",
    "r1",
    ({ see }) => see === 0,
    { reminders: change(WORLD.reminders, "r1", undefined) },
  ],
  ...[-2, 8, 11].map((days): (typeof CHANGES)[number] => [
    `when an event is, ${String(days)} days from now`,
    "calendar",
    "e1",
    (level) => !datesShown(level),
    {
      events: change(WORLD.events, "e1", {
        start: at(days),
        end: at(days, 2),
      }),
    },
  ]),
  [
    "that an event takes all day",
    "calendar",
    "e1",
    (level) => !datesShown(level),
    {
      events: change(WORLD.events, "e1", {
        start: `${day(2)}T00:00:00Z`,
        end: `${day(3)}T00:00:00Z`,
        allDay: true,
      }),
    },
  ],
  [
    "the place of an event",
    "calendar",
    "e1",
    (level) => !datesShown(level),
    { events: change(WORLD.events, "e1", { location: "Shed" }) },
  ],
  [
    "the title and the place of an event",
    "calendar",
    "e1",
    ({ see }) => see <= 20,
    { events: change(WORLD.events, "e1", { title: "Lunch", location: null }) },
  ],
  [
    "the notes of an event",
    "calendar",
    "e1",
    () => true,
    { events: change(WORLD.events, "e1", { notes: null }) },
  ],
  [
    "whether an event is there",
    "calendar",
    "e1",
    ({ see }) => see === 0,
    { events: change(WORLD.events, "e1", undefined) },
  ],
]

/** What each thing is kept in: a line that closes one of these closes it as well. */
const KEPT_IN: Readonly<Record<string, string[]>> = {
  t1: ["p1", "a1"],
  p1: ["a1"],
  r1: ["l1"],
  e1: ["c1"],
  [REPEATS]: ["c1"],
}

/** What the rules give of one thing, worked out from the lines beside the code under test. */
function levelOf(rules: GateAccessRules, area: AccessArea, id: string): Level {
  const own = decideItem([rules], "claude", { area, id, facts: NOBODY })
  const things = (KEPT_IN[id] ?? []).map((held) => `item:${area}:${held}`)
  const over = rules.lines.filter(
    ({ party, thing, see }) =>
      party === "claude" && see !== undefined && things.includes(thing)
  )
  return {
    see: Math.min(own.see, ...over.map(({ see = 100 }) => see)),
    hide: ACCESS_HIDES.filter(
      (hide) =>
        own.hide.includes(hide) ||
        over.some((line) => line.hide?.includes(hide))
    ),
  }
}

describe("invariant: what is hidden from a party changes no answer it gets", () => {
  /** Little is shown, and changes may still be proposed: where the most can be asked. */
  const little = (
    [
      [0, []],
      [5, []],
      [15, []],
      [15, ["when"]],
      [25, ["when"]],
      [100, ["when"]],
    ] as [number, AccessHide[]][]
  ).map(([see, hide]): (typeof RULES)[number] => [
    `${String(see)} open but for ${JSON.stringify(hide)}, and changes that ask`,
    {
      ...ALL_OPEN,
      lines: ALL_OPEN.lines.map((line) => ({ ...line, see, hide, act: 1 })),
    },
  ])
  /** What to-dos, reminders and events are kept in is closed, and some of them are open alone. */
  const shut: [string, GateAccessRules][] = [0, 100].map((area) => [
    `${String(area)} open, with what things are kept in closed`,
    {
      ...ALL_OPEN,
      lines: [
        ...ALL_OPEN.lines.map((line) => ({
          ...line,
          see: area,
          act: 1 as const,
        })),
        ...["todos:t1", "todos:r1", "calendar:e1"].map((id) => ({
          party: "claude",
          thing: `item:${id}`,
          see: 100,
          hide: [],
        })),
        ...["todos:p1", "todos:a1", "todos:l1", "calendar:c1"].map((id) => ({
          party: "claude",
          thing: `item:${id}`,
          see: 0,
          hide: [],
          act: 0 as const,
        })),
      ],
    },
  ])
  const all = [...RULES, ...little, ...shut]
  const each = all.flatMap(([name, rules]) =>
    (["todos", "calendar"] as const).map((area) => [name, area, rules] as const)
  )
  it.each(each)(
    "invariant: under %s, in %s",
    async (_, area, rules) => {
      const hides = CHANGES.filter(
        ([, of, id, hidden]) =>
          of === area && hidden(levelOf(rules, area, id), rules)
      )
      const s = made(rules)
      const before = await answers(s, rules, WORLD, { area })
      for (const [what, , , , to] of hides)
        expect(
          await answers(s, rules, { ...WORLD, ...to }, { area }),
          what
        ).toEqual(before)
      // Every tool again for each change takes longer than a test may on a busy machine.
    },
    30_000
  )

  it.each(RULES)(
    "invariant: counts nothing of eido's own closed steps under %s",
    async (_, rules) => {
      const party = { access: () => ({ layers: [rules] }), party: "claude" }
      const s = made(rules)
      const counted = async (...waiting: World["waiting"]) =>
        (
          await answers(s, rules, { ...WORLD, waiting }, { area: "money" })
        ).join()
      const [some, more] = [
        await counted("things.add_todo"),
        await counted("things.add_todo", "things.complete_todo"),
      ]
      expect(more === some).toBe(leastIn(party, "todos").see === 0)
    }
  )

  it.each([
    ["todos", []],
    // Nobody is shown an event's notes.
    ["calendar", ["the notes of an event"]],
  ] as const)(
    "can fail: the calls about %s tell of every change where nothing is hidden, but for %j",
    async (area, untold) => {
      const s = made(ALL_OPEN)
      const before = await answers(s, ALL_OPEN, WORLD, { area })
      const same: string[] = []
      for (const [what, of, , , to] of CHANGES) {
        if (of !== area) continue
        const world = { ...WORLD, ...to }
        if (
          (await answers(s, ALL_OPEN, world, { area })).join() === before.join()
        )
          same.push(what)
      }
      expect(same).toEqual(untold)
    }
  )

  it.each(CHANGES)(
    "invariant: tells nothing of %s, in %s, where a line closes %s alone",
    async (_what, area, id, _hidden, to) => {
      const thing = `item:${area}:${id}`
      const rules: GateAccessRules = {
        ...ALL_OPEN,
        lines: [
          ...ALL_OPEN.lines,
          { party: "claude", thing, see: 0, hide: [], act: 0 },
        ],
      }
      const s = made(rules)
      expect(await answers(s, rules, { ...WORLD, ...to }, { area })).toEqual(
        await answers(s, rules, WORLD, { area })
      )
    }
  )

  it("is hidden by some of the rules here, each of them", () => {
    for (const [what, area, id, hidden] of CHANGES)
      expect(
        all.filter(([, rules]) => hidden(levelOf(rules, area, id), rules))
          .length,
        what
      ).toBeGreaterThan(0)
  })

  it("is all the same at any time of the week, so no hour tells when one begins or ends", async () => {
    const rules: GateAccessRules = {
      edition: 1,
      dial: 0,
      groups: [],
      lines: (["area:calendar", "area:todos"] as const).map((thing) => ({
        party: "claude",
        thing,
        see: 100,
        hide: ["when"],
        act: 1,
      })),
    }
    const s = made(rules)
    const world = {
      ...WORLD,
      events: [-1, 0, 1, 2, 3, 12, 13, 14].map((days) =>
        event(`e${String(days)}`, `Visit ${String(days)}`, days)
      ),
      todos: Array.from({ length: 14 }, (_, i) =>
        todo(`d${String(i)}`, `Task ${String(i)}`, {
          dueDate: day(i * 3),
          activationDate: day(i % 7),
        })
      ),
    }
    // Calendar weeks turn at UTC midnight and to-do weeks at the Mac's, so take
    // the week that both are in.
    const utc = Date.parse("2026-12-14T00:00:00.000Z")
    const local = new Date(2026, 11, 14).getTime()
    const from = Math.max(utc, local)
    const last = Math.min(utc, local) + 7 * DAY - 1
    const first = await answers(s, rules, world, { now: from })
    expect(first.join()).toContain("Visit 13")
    const hour = 3_600_000
    const later = [31, 62, 93, 124].map((hours) => from + hours * hour)
    for (const now of [...later, last])
      expect(await answers(s, rules, world, { now })).toEqual(first)
  })
})

describe("invariant: what is hidden of a reply changes no answer about it", () => {
  const BEA = "bea@example.org"
  const FEES = "fees"
  /** A reply as it is in the mailbox. */
  type Written = {
    id: string
    from: string
    who: string
    subject: string
    text: string
    summary: string
    hours: number
    /** It is about what the plot costs. */
    fees: boolean
  }
  const written = (id: string, over: Partial<Written> = {}): Written => ({
    id,
    from: ADA,
    who: "Ada Byron",
    subject: "Re: The plot",
    text: "Tuesday works for me.",
    summary: "Tuesday works.",
    hours: 1,
    fees: false,
    ...over,
  })
  const MAIL = [
    written("r1"),
    written("r2", { from: BEA, who: "Bea Holt", hours: 2 }),
    written("r3", { hours: 3, fees: true, summary: "It costs more now." }),
  ]
  const LISTED = 5

  /** What an answer is under some rules, for this mail. Core lists the newest, as the real one does. */
  async function mailbox(rules: GateAccessRules, chosen: Level) {
    const m = await hearing(emailRules({ act: 1 }))
    current = m
    const { id } = await m.email({ cc: [BEA], replies: "every_word" })
    const edited = m.edit(id, (email) => ({
      ...email,
      replies: choice({ see: chosen.see, hide: [...chosen.hide] }),
    }))
    const sent = edited.ok ? edited.intentId : id
    await m.allow(sent)
    m.sign(rules)
    return async (mail: readonly Written[]): Promise<string> => {
      m.mail.instead = undefined
      m.mail.during = (job) => {
        if (job.kind !== "look_replies") return
        const [asked] = job.conversations
        const newest = mail
          .filter(({ from }) => asked?.people.includes(from) === true)
          .sort((a, b) => b.hours - a.hours)
        m.mail.more = newest.length > LISTED
        m.mail.conversation = {
          ...m.mail.conversation,
          maybe: mail.some(
            ({ from }) =>
              ![...(asked?.people ?? []), ...(asked?.closed ?? [])].includes(
                from
              )
          ),
        }
        m.mail.replies = newest.slice(0, LISTED).map((one): CoreReply => ({
          id: one.id,
          from: one.from,
          fact: {
            length: one.text.length,
            matches: {
              topics: [{ group: FEES, sure: one.fees ? 95 : 2 }],
              unjudged: [],
            },
          },
          text: {
            who: one.who,
            names: [one.who],
            when: at(0, one.hours),
            about: one.subject,
            text: one.text,
            summary: one.summary,
          },
        }))
      }
      return JSON.stringify(await m.replies(id))
    }
  }

  const person = {
    id: "ada",
    kind: "person" as const,
    name: "Ada",
    match: [ADA],
    about: "",
    areas: [],
  }
  const topic = {
    id: FEES,
    kind: "topic" as const,
    name: "Fees",
    match: [],
    about: "what the plot costs",
    areas: ["email" as const],
  }
  const line = (thing: string, over: object) => ({
    party: "claude",
    thing,
    ...over,
  })
  const inbox: [string, GateAccessRules][] = [
    ["a closed inbox", emailRules({ act: 1 }, { groups: [topic] })],
    [
      "Ada closed",
      emailRules(
        { act: 1 },
        {
          groups: [person, topic],
          lines: [line("group:ada", { see: 0, hide: [] })],
        }
      ),
    ],
    [
      "nothing Claude may do with Ada",
      emailRules(
        { act: 1 },
        { groups: [person, topic], lines: [line("group:ada", { act: 0 })] }
      ),
    ],
    [
      "a closed subject",
      emailRules(
        { act: 1 },
        {
          groups: [topic],
          lines: [line(`group:${FEES}`, { see: 0, hide: [] })],
        }
      ),
    ],
  ]
  const changed = (id: string, to: Partial<Written> | undefined) =>
    change(MAIL, id, to)
  type Hidden = (chosen: Level, rules: string) => boolean
  const adaClosed: Hidden = (_, rules) => rules.includes("Ada")
  const CHANGED: [string, Hidden, Written[]][] = [
    [
      "whether Ada answered",
      adaClosed,
      MAIL.filter(({ from }) => from !== ADA),
    ],
    [
      "how often Ada answered",
      adaClosed,
      [
        ...MAIL,
        ...Array.from({ length: 8 }, (_, i) =>
          written(`more${String(i)}`, { hours: 10 + i })
        ),
      ],
    ],
    [
      "a reply on the closed subject",
      (_, rules) => rules === "a closed subject",
      changed("r3", undefined),
    ],
    [
      "who wrote it",
      ({ see, hide }) => see <= 10 || hide.includes("people"),
      changed("r1", { who: "Cy Marsh" }),
    ],
    [
      "when it came",
      (chosen) => !datesShown(chosen),
      changed("r1", { hours: 7 }),
    ],
    [
      "its subject",
      ({ see }) => see <= 20,
      changed("r1", { subject: "Re: The shed roof" }),
    ],
    ["its summary", ({ see }) => see <= 29, changed("r1", { summary: "No." })],
    [
      "its words",
      ({ see }) => see < 96,
      changed("r1", { text: "Tuesday is too early for me." }),
    ],
  ]
  const levels = ([5, 15, 25, 45, 100] as const).flatMap((see) =>
    ([[], ["when"], ["people"]] as AccessHide[][]).map((hide) => ({
      see,
      hide,
    }))
  )
  const each = inbox.flatMap(([name, rules]) =>
    levels.map((level) => [name, level, rules] as const)
  )

  it.each(each)(
    "invariant: with %s and %j chosen",
    async (name, chosen, rules) => {
      const answer = await mailbox(rules, chosen)
      const before = await answer(MAIL)
      for (const [what, hidden, mail] of CHANGED)
        if (hidden(chosen, name)) expect(await answer(mail), what).toBe(before)
    }
  )

  it("can fail: where nothing is hidden, the answer tells of each change", async () => {
    const answer = await mailbox(emailRules({ act: 1 }), { see: 45, hide: [] })
    const before = await answer(MAIL)
    const told = async (mail: readonly Written[]) =>
      (await answer(mail)) !== before
    const same: string[] = []
    for (const [what, , mail] of CHANGED)
      if (!(await told(mail))) same.push(what)
    // A summary is given in place of the words.
    expect(same).toEqual(["its words"])
    const every = await mailbox(emailRules({ act: 1 }), { see: 100, hide: [] })
    expect(
      await every(changed("r1", { text: "Tuesday is too early." }))
    ).not.toBe(await every(MAIL))
  })
})

describe("invariant: datesIn", () => {
  const facts = [
    {},
    NOBODY,
    { addresses: ["ada@example.com"], senderKinds: ["written"] },
    { addresses: ["ben@example.com"], senderKinds: ["new"] },
    { others: ["ada@example.com"], senderKinds: ["new", "bulk"] },
  ]
  it("invariant: never says all while one item it gives has its date hidden", () => {
    let hidden = 0
    for (let seed = 1; seed <= 150; seed++) {
      const drawn = oddRules(seed)
      const { pick, chance } = dice(seed)
      const rules: GateAccessRules = {
        ...drawn,
        groups: [
          ...drawn.groups,
          {
            id: "new",
            kind: "sender",
            name: "New",
            match: ["new"],
            about: "",
            areas: [],
          },
        ],
        lines: [
          ...drawn.lines,
          ...["group:new", "group:email/ada", "group:codes+ada"]
            .filter(() => chance(0.5))
            .map((thing) => ({
              party: "claude",
              thing,
              see: pick([0, 5, 30, 100]),
              hide: pick([[], ["when" as const]]),
            })),
        ],
      }
      const access = {
        party: "claude",
        access: () => ({ layers: [rules] }),
      }
      for (const area of ["email", "calendar", "todos", "docs"] as const)
        for (const who of area === "email"
          ? facts
          : area === "calendar"
            ? [{}, NOBODY]
            : [NOBODY])
          for (const sure of [0, 55, 100]) {
            const listed = area === "calendar" || area === "todos"
            const level = decideItem([rules], "claude", {
              area,
              id: pick(["t1", "e1", "m1", "x"]),
              facts: who,
              ...(listed
                ? {}
                : {
                    matches: {
                      topics: [{ group: "codes", sure }],
                      unjudged: [],
                    },
                  }),
            })
            if (seeZone(level.see) === "nothing" || datesShown(level)) continue
            hidden++
            expect(datesIn(access, area), `${area} ${String(seed)}`).not.toBe(
              "all"
            )
          }
    }
    expect(hidden).toBeGreaterThan(200)
  })
})
