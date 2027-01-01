import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import type { AccessAct, AccessHide, GateAccessLine } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import type { GateRequest, Reply } from "../http"
import { propose } from "../intents"
import {
  MAIL_OPS,
  manifest,
  sample,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { contextOf } from "./rules.test-support"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

// An item takes the more private of its own line and the lines of what it is kept in: a to-do of its
// project and its area, an event of its calendar, a reminder of its list (ADR 0023).

const NOW = Date.parse("2026-12-16T10:30:00.000Z")
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString()

type Things = {
  todos?: { id: string; name: string; project?: string; area?: string }[]
  projects?: {
    id: string
    name: string
    area?: string
    notes?: string
    tags?: string[]
  }[]
  areas?: { id: string; name: string }[]
  tags?: string[]
  calendars?: { id: string; title: string; events: string[] }[]
  lists?: { id: string; title: string; reminders: string[] }[]
}

const WORLD: Things = {
  todos: [
    { id: "t1", name: "Mend the shed roof", project: "Garden" },
    { id: "t2", name: "Buy twine", area: "Home" },
    { id: "t3", name: "Order seeds" },
  ],
  projects: [
    { id: "p1", name: "Garden", area: "Home" },
    { id: "p2", name: "Kitchen" },
  ],
  areas: [
    { id: "a1", name: "Home" },
    { id: "a2", name: "Club" },
  ],
  tags: ["errand"],
  calendars: [
    { id: "c1", title: "Plots", events: ["Open day"] },
    { id: "c2", title: "Club", events: ["Meet about the plot"] },
  ],
  lists: [
    { id: "l1", title: "Chores", reminders: ["Close the vents"] },
    { id: "l2", title: "Shop", reminders: ["Get gloves"] },
  ],
}

function answer(things: Things, { path, query }: GateRequest): Reply {
  const todo = (one: NonNullable<Things["todos"]>[number]) => ({
    status: "open",
    notes: "",
    tags: [],
    area: null,
    project: null,
    dueDate: null,
    activationDate: null,
    modificationDate: null,
    creationDate: null,
    ...one,
  })
  const ok = (body: unknown): Reply => ({ status: 200, body })
  if (path === "/things/lists/Anytime")
    return ok({ items: (things.todos ?? []).map(todo) })
  if (path === "/things/lists/Upcoming") return ok({ items: [] })
  const one = things.todos?.find(({ id }) => path === `/things/items/${id}`)
  if (one !== undefined) return ok(todo(one))
  switch (path) {
    case "/things/projects":
      return ok({
        projects: (things.projects ?? []).map((project) => ({
          area: null,
          status: "open",
          headings: [],
          todoCount: 7,
          notes: "",
          dueDate: null,
          activationDate: null,
          tags: [],
          ...project,
        })),
      })
    case "/things/areas":
      return ok({ areas: things.areas ?? [] })
    case "/things/tags":
      return ok({ tags: things.tags ?? [] })
    case "/apple/calendars":
    case "/apple/reminder-lists":
      return ok({
        calendars: (path === "/apple/calendars"
          ? things.calendars
          : things.lists
        )?.map(({ id, title }) => ({ id, title, writable: true })),
      })
    case "/apple/events": {
      const own = things.calendars?.find(
        ({ id }) => id === query.get("calendarId")
      )
      return ok({
        events: own?.events.map((title, index) => ({
          id: `${own.id}-e${String(index)}`,
          calendarId: own.id,
          title,
          start: at(1),
          end: at(2),
          allDay: false,
          location: null,
          notes: null,
          recurring: false,
          hasAttendees: false,
          modifiedAt: at(-1),
        })),
      })
    }
    case "/apple/reminders": {
      const own = things.lists?.find(({ id }) => id === query.get("listId"))
      return ok({
        reminders: own?.reminders.map((title, index) => ({
          id: `${own.id}-r${String(index)}`,
          listId: own.id,
          title,
          notes: null,
          due: null,
          completed: false,
          completedAt: null,
          modifiedAt: at(-1),
        })),
      })
    }
  }
  return { status: 404, body: { code: "not_found", message: "no such item" } }
}

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const line = (
  thing: string,
  see: number,
  { hide = [], act = 1 }: { hide?: AccessHide[]; act?: AccessAct } = {}
): GateAccessLine => ({ party: "claude", thing, see, hide, act })
const OPEN = [line("area:todos", 100), line("area:calendar", 100)]

function made(lines: GateAccessLine[], things: Things = WORLD) {
  current?.cleanup()
  const s = setup([
    manifest("mail", MAIL_OPS),
    ...["things", "apple-eventkit"].map((name) => {
      const checked = validateConnectorManifest(
        structuredClone(REVIEWED_MANIFESTS[name])
      )
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value
    }),
  ])
  current = s
  signedAccess(s.db, { lines })
  const context: AssistantContext = contextOf(s, {
    dataPlane: (request) => answer(things, request),
    now: () => NOW,
  })
  const run = async (
    name: string,
    args: Record<string, unknown> = {},
    extra: Partial<AssistantContext> = {}
  ): Promise<ToolResult> => {
    const tool = ASSISTANT_TOOLS.find((one) => one.name === name)
    if (tool === undefined) throw new Error(`no tool ${name}`)
    return tool.run(args, { ...context, ...extra })
  }
  const got = async (name: string, args?: Record<string, unknown>) => {
    const result = await run(name, args)
    if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
    return result.value
  }
  const listed = async () => {
    const { items } = await got("things_list", { list: "Anytime" })
    return items as Record<string, unknown>[]
  }
  return { s, run, got, listed }
}

const ids = (items: unknown) => (items as { id: string }[]).map(({ id }) => id)

describe("a to-do in a project and an area", () => {
  it.each([
    ["its project", "p1", ["t2", "t3"]],
    ["its area, or the area of its project", "a1", ["t3"]],
  ])("invariant: is closed with %s", async (_, id, left) => {
    const { run, listed } = made([...OPEN, line(`item:todos:${id}`, 0)])
    const items = await listed()
    expect(new Set(ids(items))).toEqual(new Set(left))
    expect(JSON.stringify(items)).not.toMatch(/Garden|shed/)
    const gone = await run("things_todo", { id: "gone" })
    expect(await run("things_todo", { id: "t1" })).toEqual(gone)
    expect(await run("propose_things_complete", { id: "t1" })).toEqual(gone)
    expect(
      await run("propose_things_todo", { title: "Rake", project: "p1" })
    ).toEqual(
      await run("propose_things_todo", { title: "Rake", project: "gone" })
    )
  })

  it("gets no more than its project does, and hides all that either hides", async () => {
    const { listed } = made([
      line("area:todos", 100, { hide: ["amounts"] }),
      line("item:todos:p1", 15, { hide: ["when"] }),
    ])
    expect((await listed()).find(({ id }) => id === "t1")).toEqual({
      id: "t1",
      status: "open",
      deadline: null,
    })
  })

  it("is not opened by a line that opens its project, nor held back by one there is not", async () => {
    const { listed } = made([
      line("area:todos", 0),
      line("item:todos:p1", 100),
      line("item:todos:t2", 100),
    ])
    expect(await listed()).toMatchObject([{ id: "t2", title: "Buy twine" }])
  })

  it("does not name what itself is closed, where a line opens it alone", async () => {
    const lines = [
      ...["area:todos", "area:calendar"].map((area) => line(area, 0)),
      ...["todos:t1", "todos:t2", "todos:l1-r0", "calendar:c1-e0"].map((id) =>
        line(`item:${id}`, 100)
      ),
    ]
    const { got, listed } = made(lines)
    const items = [
      ...(await listed()),
      ...((await got("calendar_events"))["events"] as object[]),
      ...((await got("reminders_list"))["reminders"] as object[]),
    ]
    expect(items).toMatchObject([
      { title: "Mend the shed roof", project: "[hidden]", area: null },
      { title: "Buy twine", project: null, area: "[hidden]" },
      { title: "Open day", calendar: "[hidden]" },
      { title: "Close the vents", list: "[hidden]" },
    ])
  })

  it("is held to the lines for every project of that name, and to all where none is found", async () => {
    const lines = [...OPEN, line("item:todos:p9", 0)]
    const two = made(lines, {
      ...WORLD,
      projects: [
        { id: "p1", name: "Garden" },
        { id: "p9", name: "Garden" },
      ],
    })
    expect(ids(await two.listed())).not.toContain("t1")
    const none = made(lines, { ...WORLD, projects: [] })
    expect(new Set(ids(await none.listed()))).toEqual(new Set(["t2", "t3"]))
  })

  it("is private when the area of its project is", async () => {
    const { listed } = made(
      [line("area:todos", 100, { hide: ["sensitive"] })],
      {
        ...WORLD,
        projects: [{ id: "p1", name: "Garden", area: "Therapy session" }],
      }
    )
    expect((await listed()).find(({ id }) => id === "t1")).toEqual({
      id: "t1",
      withheld: true,
    })
  })

  it("is private when a tag of its project is, and so is the project", async () => {
    const { got, listed } = made(
      [line("area:todos", 100, { hide: ["sensitive"] })],
      {
        ...WORLD,
        projects: [{ id: "p1", name: "Garden", tags: ["Therapy session"] }],
      }
    )
    expect((await listed()).find(({ id }) => id === "t1")).toEqual({
      id: "t1",
      withheld: true,
    })
    expect((await got("things_projects"))["projects"]).toEqual([
      { id: "p1", withheld: true },
    ])
  })

  it("names its project as the projects do, where the notes of that say its name is a password", async () => {
    const { got, listed } = made([line("area:todos", 100)], {
      todos: [
        { id: "t1", name: "Mend the shed roof", project: "Falcon7Ridge" },
      ],
      projects: [
        {
          id: "p1",
          name: "Falcon7Ridge",
          notes: "the wifi password is Falcon7Ridge",
        },
      ],
    })
    const hidden = "[hidden]"
    expect((await got("things_projects"))["projects"]).toMatchObject([
      { title: hidden },
    ])
    const given = { title: "Mend the shed roof", project: hidden }
    expect(await listed()).toMatchObject([given])
    expect(await got("things_todo", { id: "t1" })).toMatchObject(given)
  })

  it.each([
    ["its project", { projects: [{ id: "p1", name: "Passwords" }] }],
    [
      "the area of its project",
      { projects: [{ id: "p1", name: "Garden", area: "Passwords" }] },
    ],
  ])(
    "stands under the name of %s, which says that it is a password",
    async (_, more) => {
      const { listed } = made([line("area:todos", 100)], {
        todos: [
          {
            id: "t1",
            name: "velvetharbor",
            project: more.projects[0]?.name ?? "",
          },
        ],
        ...more,
      })
      const text = JSON.stringify(await listed())
      expect(text).toContain("[hidden]")
      expect(text).not.toContain("velvetharbor")
    }
  )

  it("changes only as far as the line for its project lets it", async () => {
    const lines = (act: AccessAct) => [
      line("area:todos", 100, { act: 2 }),
      line("item:todos:p1", 100, { act }),
    ]
    const execute = { execute: () => Promise.resolve() }
    const state = async (act: AccessAct, name: string, args: object) => {
      const result = await made(lines(act)).run(name, { ...args }, execute)
      return result.outcome === "ok" ? result.value["state"] : result.outcome
    }
    for (const [name, args] of [
      ["propose_things_complete", { id: "t1" }],
      ["propose_things_schedule", { id: "t1", when: "today" }],
      ["propose_things_update", { id: "t1", title: "Rake" }],
      // Into it, and out of it.
      ["propose_things_update", { id: "t3", project: "p1" }],
      ["propose_things_update", { id: "t1", project: "p2" }],
      ["propose_things_todo", { title: "Rake", project: "p1" }],
    ] as const)
      expect(
        [
          await state(2, name, args),
          await state(1, name, args),
          await state(0, name, args),
        ],
        `${name} ${JSON.stringify(args)}`
      ).toEqual(["approved", "pending", "refused"])
  })

  it.each([
    // What the to-do is in, and what the project it goes into is in.
    ["item:todos:p1", { act: 0 }, "refused"],
    ["item:todos:p1", { act: 1 }, "pending"],
    ["item:todos:a1", { act: 0 }, "refused"],
    ["item:todos:p1", { see: 0, act: 2 }, "refused"],
    ["item:todos:p1", { see: 20, act: 2 }, "refused"],
    ["item:todos:p1", {}, "approved"],
  ] as const)(
    "changes by the rules as they are after the last read: %s to %j",
    async (thing, to, outcome) => {
      const before = [
        line("area:todos", 100, { act: 2 }),
        line("item:todos:p1", 100, { act: 2 }),
        line("item:todos:a1", 100, { act: 2 }),
      ]
      const { s, run } = made(before)
      let reads = 0
      const result = await run(
        "propose_things_update",
        { id: "t1", title: "Rake", project: "p2" },
        {
          execute: () => Promise.resolve(),
          dataPlane: (request) => {
            // The to-do is read with the first list of projects, and where it goes with the second.
            if (request.path === "/things/projects" && ++reads === 2)
              signedAccess(s.db, {
                lines: before.map((one) =>
                  one.thing === thing ? { ...one, ...to } : one
                ),
              })
            return answer(WORLD, request)
          },
        }
      )
      expect(reads).toBe(2)
      expect(
        result.outcome === "ok" ? result.value["state"] : result.outcome
      ).toBe(outcome)
    }
  )
})

describe("the lists, the calendars and the areas a party is named", () => {
  const named = async (lines: GateAccessLine[], things?: Things) => {
    const { got } = made(lines, things)
    const areas = await got("things_areas_tags")
    const calendars = await got("calendar_list")
    const lists = await got("reminders_list")
    return [areas["areas"], calendars["calendars"], lists["lists"]].map(ids)
  }

  it("are those it gets something of", async () => {
    expect(await named(OPEN)).toEqual([
      ["a1", "a2"],
      ["c1", "c2"],
      ["l1", "l2"],
    ])
    const shut = { act: 0 as const }
    expect(
      await named([
        line("area:todos", 0, shut),
        line("area:calendar", 0, shut),
        line("item:todos:l2-r0", 100, shut),
        line("item:calendar:c2-e0", 100, shut),
        line("item:todos:t2", 100, shut),
      ])
    ).toEqual([[], [], ["l2"]])
  })

  it("leave out one that a line closes, with all that is in it", async () => {
    const lines = [
      ...OPEN,
      ...["item:todos:a1", "item:todos:l1", "item:calendar:c1"].map((thing) =>
        line(thing, 0, { act: 0 })
      ),
    ]
    expect(await named(lines)).toEqual([["a2"], ["c2"], ["l2"]])
    const { got, run } = made(lines)
    const told = [
      await got("calendar_events", { days: 3 }),
      await got("reminders_list"),
    ]
    expect(JSON.stringify(told)).toMatch(/Meet about the plot.*Get gloves/)
    expect(JSON.stringify(told)).not.toMatch(/Open day|Close the vents/)
    const event = { title: "Dig", start: at(1), end: at(2) }
    for (const [name, key, args] of [
      ["propose_reminder", "listId", { title: "Rake" }],
      ["propose_calendar_event", "calendarId", event],
      ["propose_calendar_event_update", "calendarId", { id: "c1-e0" }],
      ["propose_things_project", "area", { title: "Shed" }],
    ] as const) {
      const into = (id: string) => run(name, { ...args, [key]: id })
      const closed = await into(
        key === "listId" ? "l1" : key === "area" ? "a1" : "c1"
      )
      expect(closed.outcome, name).toBe("refused")
      expect(await into("gone"), name).toEqual(closed)
    }
  })

  it("stand above what is in them: an event in a calendar of passwords is one", async () => {
    const { got } = made([line("area:calendar", 100)], {
      calendars: [{ id: "c1", title: "Passwords", events: ["velvetharbor"] }],
    })
    const text = JSON.stringify(await got("calendar_events"))
    expect(text).toContain("[hidden]")
    expect(text).not.toContain("velvetharbor")
  })

  it("make an event private whose own line hides private subjects", async () => {
    const { got } = made(
      [
        line("area:calendar", 100),
        line("item:calendar:c1-e0", 100, { hide: ["sensitive"] }),
      ],
      {
        calendars: [
          { id: "c1", title: "Therapy session", events: ["Tuesday", "Friday"] },
        ],
      }
    )
    const { events } = await got("calendar_events")
    expect(events).toHaveLength(2)
    expect(JSON.stringify(events)).toMatch(/Friday/)
    expect(JSON.stringify(events)).not.toMatch(/Tuesday/)
  })

  it("leaves the times of a private calendar out of busy times, as out of the events", async () => {
    const things = {
      calendars: [
        { id: "c1", title: "Therapy session", events: ["Tuesday"] },
        { id: "c2", title: "Club", events: [] },
      ],
    }
    const busy = async (hide: AccessHide[]) => {
      const { got } = made([line("area:calendar", 100, { hide })], things)
      return [
        (await got("calendar_busy"))["busy"],
        (await got("calendar_events"))["events"],
      ].map((list) => (list as unknown[]).length)
    }
    expect(await busy([])).toEqual([1, 1])
    expect(await busy(["sensitive"])).toEqual([0, 0])
  })
})

describe("approvals_waiting", () => {
  const waiting = async (
    lines: GateAccessLine[],
    kinds: (Parameters<typeof sample>[0] | Record<string, unknown>)[],
    own: Record<string, unknown>[] = []
  ) => {
    const { s, got } = made(lines)
    for (const kind of kinds)
      propose(s.db, s.policy, {
        intent:
          typeof kind === "string"
            ? sample(kind)
            : { kind: "things.add_todo", args: kind },
        origin: "reactive",
        waits: true,
      })
    for (const args of own)
      propose(s.db, s.policy, {
        intent: { kind: "things.add_todo", args },
        origin: "reactive",
        party: "claude",
        waits: true,
      })
    const { byKind, oldestAt } = await got("approvals_waiting")
    return [byKind, oldestAt === null ? null : "at"]
  }

  it("counts a step of eido's where all it is about is open, and says since when where dates are", async () => {
    const todos = (see: number, hide: AccessHide[] = []) => [
      line("area:todos", see, { hide }),
    ]
    const added = { "things.add_todo": 1 }
    expect(await waiting(todos(100), ["things.add_todo"])).toEqual([
      added,
      "at",
    ])
    expect(await waiting(todos(100, ["when"]), ["things.add_todo"])).toEqual([
      added,
      null,
    ])
    expect(await waiting(todos(5), ["things.add_todo"])).toEqual([added, null])
    expect(await waiting(todos(0), ["things.add_todo"])).toEqual([{}, null])
    expect(await waiting(todos(100), ["email.archive"])).toEqual([{}, null])
  })

  it("counts no change of eido's to an item where something is closed, and one that is new all the same", async () => {
    const closed = [...OPEN, line("item:todos:t9", 0)]
    const kinds = ["things.add_todo", "things.complete_todo"] as const
    expect(await waiting(OPEN, [...kinds])).toEqual([
      { "things.add_todo": 1, "things.complete_todo": 1 },
      "at",
    ])
    expect(await waiting(closed, [...kinds])).toEqual([
      { "things.add_todo": 1 },
      "at",
    ])
  })

  it("counts a new to-do of eido's in a project only where nothing is closed, as the project may be in that", async () => {
    const added = [{ title: "Rake", project: "p1" }]
    const one = { "things.add_todo": 1 }
    expect(await waiting(OPEN, added)).toEqual([one, "at"])
    for (const id of ["a1", "p1"])
      expect(
        await waiting([...OPEN, line(`item:todos:${id}`, 0)], added)
      ).toEqual([{}, null])
    expect(
      await waiting(
        [...OPEN, line("item:todos:a1", 100, { hide: ["when"] })],
        added
      )
    ).toEqual([one, null])
  })

  it("counts its own while it may still see or do something there", async () => {
    const own = [{ title: "Rake", project: "p1" }]
    const one = { "things.add_todo": 1 }
    expect(await waiting(OPEN, [], own)).toEqual([one, "at"])
    expect(await waiting([line("area:todos", 0)], [], own)).toEqual([one, null])
  })
})
