import { StatementSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ASSISTANT_KINDS,
  KIND_ACCESS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  takeOffers,
} from "@eido/schemas"
import type {
  AccessHide,
  AssistantSurface,
  ConnectorManifest,
} from "@eido/schemas"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { append } from "../audit"
import type { GateRequest, Reply } from "../http"
import {
  decidePending,
  editIntent,
  intentStatus,
  pendingIntents,
  propose,
  transition,
} from "../intents"
import {
  auditRows,
  CALENDAR_OPS,
  FILE_OPS,
  MAIL_OPS,
  manifest,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createExecutor } from "../executor"
import { accessHash, accessState, closeAccess } from "../access/layers"
import { createThingsTransport, THINGS_WRITERS } from "../things/things-writers"
import { ArgumentError } from "./args"
import { openRules } from "./rules.test-support"
import {
  advertisedDescription,
  ASSISTANT_TOOLS,
  offeredTools,
  proposedBy,
  RUN_WAIT_MS,
} from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

const NOW = Date.parse("2026-12-12T10:00:00.000Z")
const HOUR = 3_600_000

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

type Route = (request: GateRequest) => Reply

/** Nothing for a to-do to be kept in, where a test says nothing of it. */
const NO_PLACES: Record<string, Route> = {
  "/things/projects": () => ({ status: 200, body: { projects: [] } }),
  "/things/areas": () => ({ status: 200, body: { areas: [] } }),
}

function todo(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    status: "open",
    notes: "private notes",
    tags: [],
    area: null,
    project: null,
    dueDate: null,
    activationDate: null,
    modificationDate: null,
    creationDate: null,
    ...extra,
  }
}

/** Data-plane routes for open to-dos with these ids, so a change to one can be proposed. */
function todoRoutes(...ids: string[]): Record<string, Route> {
  return Object.fromEntries(
    ids.map((id) => [
      `/things/items/${id}`,
      () => ({ status: 200, body: todo(id, "Buy stamps") }),
    ])
  )
}

const REMINDER_ROUTES: Record<string, Route> = {
  "/apple/reminder-lists": () => ({
    status: 200,
    body: {
      calendars: [
        { id: "l1", title: "Errands", writable: true },
        { id: "l2", title: "Therapy session", writable: true },
      ],
    },
  }),
  "/apple/reminders": (request) => ({
    status: 200,
    body: {
      reminders:
        request.query.get("listId") === "l1"
          ? [
              reminder("r1", "Buy milk"),
              reminder("r2", "Pick up prescription"),
              reminder("r3", "Done thing", { completed: true }),
            ]
          : [reminder("r4", "Bring the form")],
    },
  }),
}

function reminder(
  id: string,
  title: string,
  extra: Record<string, unknown> = {}
) {
  return {
    id,
    listId: "l1",
    title,
    notes: "hidden notes",
    due: null,
    completed: false,
    completedAt: null,
    modifiedAt: new Date(NOW).toISOString(),
    ...extra,
  }
}

function context(
  routes: Record<string, Route> = {},
  connectors?: readonly ConnectorManifest[]
): {
  context: AssistantContext
  requests: GateRequest[]
  notified: () => number
} {
  current = setup(connectors)
  openRules(current.db, 1)
  const requests: GateRequest[] = []
  let notified = 0
  const s = current
  return {
    requests,
    notified: () => notified,
    context: {
      db: s.db,
      policy: s.policy,
      party: "claude",
      access: () => accessState(s.db),
      now: () => NOW,
      notifyPending: () => {
        notified += 1
      },
      dataPlane: (request) => {
        requests.push(request)
        const route = routes[request.path] ?? NO_PLACES[request.path]
        return route === undefined
          ? { status: 404, body: { code: "not_found", message: "not found" } }
          : route(request)
      },
    },
  }
}

async function run(
  name: string,
  args: Record<string, unknown>,
  ctx: AssistantContext
): Promise<ToolResult> {
  const tool = ASSISTANT_TOOLS.find((candidate) => candidate.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool.run(args, ctx)
}

function value(result: ToolResult): Record<string, unknown> {
  if (result.outcome === "withheld") throw new Error(result.reason)
  if (result.outcome !== "ok") throw new Error(result.message)
  return result.value
}

function withApple(): readonly ConnectorManifest[] {
  const apple = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
  )
  if (!apple.ok) throw new Error(apple.errors.join("; "))
  return [
    manifest("mail", MAIL_OPS),
    manifest("calendar", CALENDAR_OPS),
    manifest("files", FILE_OPS),
    manifest("things", THINGS_OPS),
    apple.value,
  ]
}

describe("offeredTools", () => {
  const every = [
    ...new Set(ASSISTANT_TOOLS.flatMap((tool) => tool.surface ?? [])),
  ]
  const names = (surfaces: AssistantSurface[], party = "claude") => {
    const s = current ?? setup(withApple())
    current = s
    return offeredTools(s.db, surfaces, {
      party,
      access: () => accessState(s.db),
    }).map((offer) => offer.tool.name)
  }

  it("offers only the content-free status tools while every line is closed", () => {
    current = setup(withApple())
    signedAccess(current.db, {})
    expect(names(every)).toEqual([
      "approvals_waiting",
      "proposal_status",
      "connector_health",
    ])
  })

  it("offers nothing at all to a party the rules do not know", () => {
    current = setup(withApple())
    openRules(current.db, 2)
    expect(names(every, "someone-else")).toEqual([])
  })

  it("offers each surface's tools only when it is named", () => {
    current = setup(withApple())
    openRules(current.db, 1)
    expect(names(["things"])).toEqual([
      "changes_since",
      "things_list",
      "things_due",
      "things_todo",
      "things_projects",
      "things_areas_tags",
    ])
    expect(names(["calendar"])).toEqual([
      "changes_since",
      "calendar_events",
      "calendar_list",
    ])
    expect(names(["calendar_busy"])).toEqual(["calendar_busy"])
    expect(names(["reminders"])).toEqual(["changes_since", "reminders_list"])
    expect(names(["replies"])).toEqual(["reply_tracking"])
    expect(names(["answers"])).toEqual(["ask_local"])
    expect(names(["look"])).toEqual(["look", "changes_since"])
    // Texts are not set up on this Mac.
    expect(names(["texts"])).toEqual([])
    expect(names(["proposals"])).toEqual([
      "proposal_status",
      "propose_things_todo",
      "propose_routine",
      "propose_things_schedule",
      "propose_things_complete",
      "propose_things_update",
      "propose_things_cancel",
      "propose_things_project",
      "propose_reminder",
      "propose_reminder_complete",
      "propose_calendar_event",
      "propose_calendar_event_update",
      "propose_group",
    ])
  })

  it("offers what a proposal has to name to a party that may only propose", () => {
    current = setup(withApple())
    openRules(current.db, 1, { see: 0 })
    expect(names(["things", "calendar", "reminders", "calendar_busy"])).toEqual(
      ASSISTANT_TOOLS.filter((tool) => tool.forProposals === true).map(
        (tool) => tool.name
      )
    )
  })

  const opening = (
    lines: [area: string, see: number][],
    surfaces: AssistantSurface[] = ["answers"]
  ) => {
    current = setup(withApple())
    const { db } = current
    signedAccess(db, {
      lines: lines.map(([area, see]) => ({
        party: "claude",
        thing: `area:${area}`,
        see,
        hide: [],
      })),
    })
    const access = { party: "claude", access: () => accessState(db) }
    return offeredTools(db, surfaces, access)
      .filter(({ tool }) => tool.namesAreas === true)
      .map(advertisedDescription)
  }

  it("offers the catch-up call for exactly the areas the tools it gathers read", () => {
    const named = (
      lines: [area: string, see: number][],
      surfaces: AssistantSurface[]
    ) => {
      const [described] = opening(lines, surfaces)
      current?.cleanup()
      current = undefined
      return described?.replace(/^.*open to you now: /, "")
    }
    const all: [string, number][] = [
      ["email", 10],
      ["money", 45],
      ["calendar", 100],
      ["todos", 100],
    ]
    expect(named(all, ["look", "things", "calendar"])).toBe(
      "email, money, calendar, to-dos."
    )
    // Not past the ceiling on the Mac, nor through a tool that gives nothing at this level.
    expect(named(all, ["look"])).toBe("email, money.")
    expect(named(all, ["reminders"])).toBe("to-dos.")
    expect(named([["calendar", 100]], ["calendar_busy", "things"])).toBe(
      undefined
    )
    expect(named(all, ["status", "calendar_busy", "proposals"])).toBe(undefined)
    // It never tells of a memory that changed.
    expect(named([["memories", 100]], ["look"])).toBe(undefined)
    expect(named([["memories", 100], ...all], ["look"])).toBe("email, money.")
  })

  it("offers questions only where eido can answer from what is open, and names those areas", () => {
    // A payment is no document, so an answer never draws on one.
    expect(opening([["money", 100]])).toEqual([])
    current?.cleanup()
    // An answer is a summary: who and when is not enough for one.
    expect(opening([["email", 25]])).toEqual([])
    current?.cleanup()
    const [described] = opening([
      ["todos", 100],
      ["money", 100],
      ["email", 45],
      ["texts", 20],
    ])
    expect(described).toMatch(
      /It answers from what is open to you now: email, to-dos\.$/
    )
    // What is held back, or that anything is, is not said.
    expect(described).not.toMatch(
      /texts|money|calendar|documents|rule|withh|private/i
    )
  })

  it("offers no question and no catch-up call before the owner has rules of their own, though to-dos are open", () => {
    current = setup(withApple())
    const { db } = current
    expect(accessState(db).layers[0]?.lines).toContainEqual(
      expect.objectContaining({
        party: "claude",
        thing: "area:todos",
        see: 100,
      })
    )
    expect(names(["answers"])).toEqual([])
    expect(names(["things"])).toContain("things_list")
    expect(names(["things"])).not.toContain("changes_since")
    // Closing something, or taking none of the new defaults, takes no passkey and opens it to nobody.
    const rules = accessState(db).layers[0]
    if (rules === undefined) throw new Error("no rules")
    closeAccess(db, {
      rules: takeOffers(rules, false, ["claude"], new Set()),
      replaces: accessHash(accessState(db).layers),
    })
    expect(accessState(db).chosen).toBe(true)
    expect(names(["answers"])).toEqual([])
    signedAccess(db, rules)
    expect(names(["answers"])).toEqual(["ask_local"])
    expect(names(["things"])).toContain("changes_since")
  })

  it("offers no proposal in an area the owner closed to changes", () => {
    current = setup(withApple())
    signedAccess(current.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 0 },
        { party: "claude", thing: "area:calendar", act: 1 },
      ],
    })
    expect(names(["proposals"])).toEqual([
      "proposal_status",
      "propose_calendar_event",
      "propose_calendar_event_update",
      "propose_group",
    ])
  })

  it("says which area each tool belongs to, as the kind it proposes does", () => {
    const proposed = ASSISTANT_TOOLS.flatMap((tool) =>
      tool.proposes === undefined ? [] : [[tool.areas, tool.proposes] as const]
    )
    for (const [areas, kind] of proposed)
      expect(areas, kind).toEqual([KIND_ACCESS[kind].area])
    expect(proposed.map(([, kind]) => kind).sort()).toEqual(
      [...ASSISTANT_KINDS].sort()
    )
  })

  it("holds nothing of the owner's in a tool that belongs to no area", () => {
    expect(
      ASSISTANT_TOOLS.filter((tool) => tool.areas === "status").map(
        (tool) => tool.name
      )
    ).toEqual(["approvals_waiting", "proposal_status", "connector_health"])
  })

  it("never offers a tool for money, deletes or files, nor one for mail but propose_email and its replies", () => {
    for (const tool of ASSISTANT_TOOLS)
      if (!["propose_email", "email_replies"].includes(tool.name))
        expect(tool.name).not.toMatch(/mail|file|delete|pay|money|send/)
  })
})

describe("status tools", () => {
  it("counts waiting approvals by kind without their content", async () => {
    const { context: ctx } = context(todoRoutes("todo-1", "todo-2"))
    await run("propose_things_complete", { id: "todo-1" }, ctx)
    await run("propose_things_complete", { id: "todo-2" }, ctx)
    const result = value(await run("approvals_waiting", {}, ctx))
    expect(result).toMatchObject({
      waiting: 2,
      byKind: { "things.complete_todo": 2 },
    })
    expect(JSON.stringify(result)).not.toContain("todo-1")
  })

  it("reports connector names and health only", async () => {
    const { context: ctx } = context()
    const result = value(await run("connector_health", {}, ctx))
    expect(Array.isArray(result["connectors"])).toBe(true)
  })

  it("shows a disabled connector as off and one never set up as not_set_up", async () => {
    const { context: ctx } = context()
    ctx.db
      .prepare("UPDATE connectors SET enabled = 0 WHERE name = 'mail'")
      .run()
    const result = value(await run("connector_health", {}, ctx))
    const connectors = result["connectors"]
    expect(connectors).toEqual(
      expect.arrayContaining([
        { name: "mail", enabled: false, health: "healthy" },
        { name: "things", enabled: true, health: "healthy" },
        { name: "apple-eventkit", enabled: false, health: "not_set_up" },
        { name: "gmail", enabled: false, health: "not_set_up" },
        { name: "messages", enabled: false, health: "not_set_up" },
        { name: "proton-mail", enabled: false, health: "not_set_up" },
      ])
    )
    expect(connectors).toHaveLength(8)
  })

  it("says stopped and refused, in the app's words, for a connector the gate turned off after macOS refused it", async () => {
    const { context: ctx } = context()
    ctx.db
      .prepare(
        "UPDATE connectors SET enabled = 0, health = 'open', last_error = 'auth_failed' WHERE name = 'things'"
      )
      .run()
    const result = value(await run("connector_health", {}, ctx))
    expect(result["connectors"]).toEqual(
      expect.arrayContaining([
        {
          name: "things",
          enabled: false,
          health: "stopped",
          reason: "refused",
          says: "macOS does not let eido use Things.",
        },
      ])
    )
    expect(JSON.stringify(result)).not.toContain('"open"')
  })

  it("names no reason for a connector eido has no words for, and never passes its error through", async () => {
    const { context: ctx } = context()
    ctx.db
      .prepare(
        "UPDATE connectors SET health = 'degraded', last_error = 'something private happened' WHERE name = 'mail'"
      )
      .run()
    const result = value(await run("connector_health", {}, ctx))
    expect(result["connectors"]).toEqual(
      expect.arrayContaining([
        { name: "mail", enabled: true, health: "degraded" },
      ])
    )
    expect(JSON.stringify(result)).not.toContain("private")
  })
})

describe("connector_health for Things", () => {
  it.each([
    ["timeout", "degraded", "not-answering", "Things is not answering."],
    ["not_open", "open", "not-open", "Things is not open on the Mac."],
    [
      "error",
      "degraded",
      "retrying",
      "eido got no answer from Things just now.",
    ],
  ])(
    "tells %s apart from any other error",
    async (lastError, health, reason, says) => {
      const { context: ctx } = context()
      ctx.db
        .prepare(
          "UPDATE connectors SET health = ?, last_error = ? WHERE name = 'things'"
        )
        .run(health, lastError)
      const result = value(await run("connector_health", {}, ctx))
      expect(result["connectors"]).toEqual(
        expect.arrayContaining([
          {
            name: "things",
            enabled: true,
            health: health === "open" ? "stopped" : health,
            reason,
            says,
          },
        ])
      )
    }
  )
})

describe("Things reads", () => {
  it("reads one list through the data plane and drops notes", async () => {
    const { context: ctx, requests } = context({
      "/things/lists/Inbox": () => ({
        status: 200,
        body: {
          items: [
            todo("t1", "Buy stamps", {
              tags: ["errand"],
              project: "House",
              dueDate: "2026-12-14",
            }),
          ],
        },
      }),
    })
    const result = value(await run("things_list", { list: "Inbox" }, ctx))
    expect(requests.map((r) => [r.method, r.path])).toEqual([
      ["GET", "/things/projects"],
      ["GET", "/things/lists/Inbox"],
    ])
    expect(result).toEqual({
      items: [
        {
          id: "t1",
          title: "Buy stamps",
          status: "open",
          project: "House",
          area: null,
          tags: ["errand"],
          deadline: "2026-12-14",
        },
      ],
    })
    expect(JSON.stringify(result)).not.toContain("private notes")
  })

  it("invariant: verifies the signed log once for a list, however long, and after it only what is new", async () => {
    const { context: ctx } = context({
      "/things/lists/Today": () => ({
        status: 200,
        body: {
          items: Array.from({ length: 200 }, (_, index) =>
            todo(`t${String(index)}`, "Buy stamps")
          ),
        },
      }),
    })
    const iterate = vi.spyOn(StatementSync.prototype, "iterate")
    const walks = () => iterate.mock.calls.splice(0).map(([seq]) => seq)
    const newest = auditRows(ctx.db).length
    expect(value(await run("things_list", {}, ctx))["items"]).toHaveLength(200)
    expect(walks()).toEqual([0])
    append(ctx.db, {
      actor: "gate",
      action: "assistant.tool_call.ok",
      target: "things_list",
      detailHash: "0".repeat(64),
    })
    await run("things_list", {}, ctx)
    expect(walks()).toEqual([newest])
    iterate.mockRestore()
  })

  it("withholds a to-do the sensitivity rules flag", async () => {
    const { context: ctx } = context({
      "/things/lists/Today": () => ({
        status: 200,
        body: { items: [todo("t2", "Call the doctor about results")] },
      }),
    })
    expect(value(await run("things_list", {}, ctx))).toEqual({
      items: [{ id: "t2", withheld: true }],
    })
  })

  it("asks for the deadline list with the days given", async () => {
    const { context: ctx, requests } = context({
      "/things/lists/deadline": () => ({ status: 200, body: { items: [] } }),
    })
    await run("things_due", { days: 3 }, ctx)
    expect(requests.at(-1)?.query.get("daysAhead")).toBe("3")
  })

  it("refuses a list it does not offer and passes on a gate failure", async () => {
    const { context: ctx } = context({
      "/things/lists/Today": () => ({
        status: 502,
        body: { code: "things_unavailable", message: "Things is unavailable" },
      }),
    })
    await expect(run("things_list", { list: "Logbook" }, ctx)).rejects.toThrow(
      ArgumentError
    )
    await expect(run("things_list", { extra: 1 }, ctx)).rejects.toThrow(
      /unexpected argument extra/
    )
    expect(await run("things_list", {}, ctx)).toEqual({
      outcome: "failed",
      message: "Things is unavailable",
    })
  })

  it("fails rather than pass on a body that is not a to-do list", async () => {
    const { context: ctx } = context({
      "/things/lists/Today": () => ({ status: 200, body: { items: "nope" } }),
    })
    expect((await run("things_list", {}, ctx)).outcome).toBe("failed")
  })
})

describe("Things detail reads", () => {
  it("returns one to-do with its notes, cut to the limit", async () => {
    const { context: ctx, requests } = context({
      "/things/items/t%201": () => ({
        status: 200,
        body: todo("t 1", "Plan trip", {
          notes: "pack the blue bag ".repeat(400),
          activationDate: "2026-12-13",
        }),
      }),
    })
    const result = value(await run("things_todo", { id: "t 1" }, ctx))
    expect(requests.map((r) => r.path)).toEqual([
      "/things/projects",
      "/things/items/t%201",
    ])
    expect(result).toMatchObject({
      id: "t 1",
      title: "Plan trip",
      when: "2026-12-13",
    })
    expect(String(result["notes"])).toHaveLength(4000)
  })

  it("withholds a flagged to-do, and only the notes when only they are flagged", async () => {
    const { context: ctx } = context({
      "/things/items/t1": () => ({
        status: 200,
        body: todo("t1", "Call the doctor about results"),
      }),
      "/things/items/t2": () => ({
        status: 200,
        body: todo("t2", "Errand", { notes: "ask about the biopsy results" }),
      }),
    })
    expect(value(await run("things_todo", { id: "t1" }, ctx))).toEqual({
      id: "t1",
      withheld: true,
    })
    const second = value(await run("things_todo", { id: "t2" }, ctx))
    expect(second).toMatchObject({ title: "Errand", notesWithheld: true })
    expect(JSON.stringify(second)).not.toContain("biopsy")
  })

  it("invariant: tells the day of no to-do whose dates are hidden, by a list or a window", async () => {
    const items = [
      todo("t1", "Water the beds", { dueDate: "2026-12-14" }),
      todo("t2", "Mend the shed", { dueDate: "2026-12-15" }),
    ]
    const list = () => ({ status: 200, body: { items } })
    const { context: ctx, requests } = context({
      "/things/lists/Today": list,
      "/things/lists/Inbox": list,
      "/things/lists/Anytime": () => ({ status: 200, body: { items: [] } }),
      "/things/lists/Upcoming": list,
      "/things/lists/deadline": list,
      "/things/projects": () => ({ status: 200, body: { projects: [] } }),
    })
    const rules = (thing: string, see: number, hide: AccessHide[]) => {
      signedAccess(ctx.db, {
        lines: [
          { party: "claude", thing: "area:todos", see: 100, hide: [] },
          { party: "claude", thing, see, hide },
        ].slice(thing === "area:todos" ? 1 : 0),
      })
    }
    const ids = async (name: string, args = {}) =>
      (value(await run(name, args, ctx))["items"] as { id: string }[]).map(
        ({ id }) => id
      )
    const ahead = () => requests.at(-1)?.query.get("daysAhead")

    expect(await ids("things_list")).toEqual(["t1", "t2"])
    expect(await ids("things_due", { days: 2 })).toEqual(["t1", "t2"])
    expect(ahead()).toBe("2")

    rules("item:todos:t1", 100, ["when"])
    expect(await ids("things_list")).toEqual(["t2"])
    expect(await ids("things_list", { list: "Inbox" })).toEqual(["t2", "t1"])
    expect(await ids("things_due", { days: 3 })).toEqual(["t2", "t1"])
    expect(await ids("things_due", { days: 2 })).toEqual(["t1"])
    // It is in Anytime from Upcoming, whether or not its day has come, and there no dated one is.
    expect(await ids("things_list", { list: "Anytime" })).toEqual(["t1"])

    for (const [see, hide] of [
      [100, ["when"]],
      [10, []],
    ] as const) {
      rules("area:todos", see, [...hide])
      expect(await run("things_list", {}, ctx)).toMatchObject({
        outcome: "refused",
      })
      expect(await run("things_due", { days: 2 }, ctx)).toEqual(
        await run("things_due", { days: 30 }, ctx)
      )
      // To the end of the week 30 days from now is in, and a day more.
      expect(ahead()).toBe("37")
    }
  })

  it("lists open projects without notes and withholds flagged ones", async () => {
    const project = (id: string, name: string, status = "open") => ({
      id,
      name,
      area: null,
      status,
      headings: [],
      todoCount: 2,
      notes: "project notes",
    })
    const { context: ctx } = context({
      "/things/projects": () => ({
        status: 200,
        body: {
          projects: [
            project("p1", "Kitchen"),
            project("p2", "Old thing", "completed"),
            project("p3", "Therapy diagnosis paperwork"),
          ],
        },
      }),
    })
    const result = value(await run("things_projects", {}, ctx))
    expect(result).toEqual({
      projects: [
        { id: "p1", title: "Kitchen", area: null, deadline: null },
        { id: "p3", withheld: true },
      ],
    })
    expect(JSON.stringify(result)).not.toContain("project notes")
  })

  it("names areas and tags, leaving flagged names out", async () => {
    const { context: ctx } = context({
      "/things/areas": () => ({
        status: 200,
        body: { areas: [{ id: "a1", name: "Home" }] },
      }),
      "/things/tags": () => ({
        status: 200,
        body: { tags: ["errand", "diagnosis"] },
      }),
    })
    expect(value(await run("things_areas_tags", {}, ctx))).toEqual({
      areas: [{ id: "a1", title: "Home" }],
      tags: ["errand"],
    })
  })
})

describe("calendar_busy", () => {
  const event = (start: number, end: number, extra = {}) => ({
    id: `e${String(start)}`,
    calendarId: "c1",
    title: "Secret meeting",
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    allDay: false,
    location: "Room 4",
    notes: "agenda",
    hasAttendees: true,
    recurring: false,
    modifiedAt: new Date(NOW).toISOString(),
    ...extra,
  })

  it("returns merged busy times across calendars, with no titles or places", async () => {
    const { context: ctx, requests } = context({
      "/apple/calendars": () => ({
        status: 200,
        body: {
          calendars: [
            { id: "c1", title: "Work", writable: true },
            { id: "c2", title: "Home", writable: true },
          ],
        },
      }),
      "/apple/events": (request) => ({
        status: 200,
        body: {
          events:
            request.query.get("calendarId") === "c1"
              ? [
                  event(NOW + HOUR, NOW + 2 * HOUR),
                  event(NOW, NOW + 24 * HOUR, { allDay: true }),
                ]
              : [event(NOW + 1.5 * HOUR, NOW + 3 * HOUR)],
        },
      }),
    })
    const result = value(await run("calendar_busy", { days: 2 }, ctx))
    expect(result).toEqual({
      from: "2026-12-12T10:00:00.000Z",
      to: "2026-12-14T10:00:00.000Z",
      busy: [
        { start: "2026-12-12T11:00:00.000Z", end: "2026-12-12T13:00:00.000Z" },
      ],
    })
    expect(JSON.stringify(result)).not.toMatch(/Secret|Room|agenda|Work/)
    expect(requests.filter((r) => r.path === "/apple/events")).toHaveLength(2)
  })

  const oneCalendar = (...events: ReturnType<typeof event>[]) => ({
    "/apple/calendars": () => ({
      status: 200,
      body: { calendars: [{ id: "c1", title: "Work", writable: true }] },
    }),
    "/apple/events": () => ({ status: 200, body: { events } }),
  })
  const drawn = (see: number, hide: AccessHide[], thing = "area:calendar") => ({
    party: "claude",
    thing,
    see,
    hide,
  })

  it("says nothing of times, and is not offered, where the owner gives only that something is there", async () => {
    const { context: ctx, requests } = context(
      oneCalendar(event(NOW + HOUR, NOW + 2 * HOUR)),
      withApple()
    )
    const offered = () =>
      offeredTools(ctx.db, ["calendar_busy"], ctx).map(({ tool }) => tool.name)
    const at = async (rules: Parameters<typeof signedAccess>[1]) => {
      signedAccess(ctx.db, rules)
      return (await run("calendar_busy", {}, ctx)).outcome
    }
    for (const rules of [
      { dial: 1 },
      ...[1, 5, 10].map((see) => ({ lines: [drawn(see, [])] })),
      { lines: [drawn(100, ["when"])] },
    ]) {
      expect(await at(rules)).toBe("refused")
      expect(offered()).toEqual([])
    }
    expect(requests).toEqual([])
    for (const rules of [{ dial: 2 }, { lines: [drawn(11, [])] }]) {
      expect(await at(rules)).toBe("ok")
      expect(offered()).toEqual(["calendar_busy"])
    }
  })

  it("leaves out an event whose own line gives no time", async () => {
    const first = event(NOW + HOUR, NOW + 2 * HOUR)
    const second = event(NOW + 5 * HOUR, NOW + 6 * HOUR)
    const { context: ctx } = context(oneCalendar(first, second))
    for (const line of [
      drawn(10, [], `item:calendar:${first.id}`),
      drawn(100, ["when"], `item:calendar:${first.id}`),
    ]) {
      signedAccess(ctx.db, { lines: [drawn(80, []), line] })
      expect(value(await run("calendar_busy", {}, ctx))["busy"]).toEqual([
        { start: second.start, end: second.end },
      ])
    }
  })

  it("refuses a window over 14 days", async () => {
    const { context: ctx } = context()
    await expect(run("calendar_busy", { days: 30 }, ctx)).rejects.toThrow(
      /days must be a whole number from 1 to 14/
    )
  })
})

describe("calendar_events", () => {
  const event = (start: number, title: string, extra = {}) => ({
    id: `e${String(start)}`,
    calendarId: "c1",
    title,
    start: new Date(start).toISOString(),
    end: new Date(start + HOUR).toISOString(),
    allDay: false,
    location: "Room 4",
    notes: "agenda notes",
    hasAttendees: true,
    recurring: false,
    modifiedAt: new Date(NOW).toISOString(),
    ...extra,
  })

  it("lists events in order with no notes or guests, withholding flagged ones", async () => {
    const { context: ctx, requests } = context({
      "/apple/calendars": () => ({
        status: 200,
        body: { calendars: [{ id: "c1", title: "Work", writable: true }] },
      }),
      "/apple/events": () => ({
        status: 200,
        body: {
          events: [
            event(NOW + 3 * HOUR, "Planning"),
            event(NOW + HOUR, "Therapy session"),
          ],
        },
      }),
    })
    const result = value(await run("calendar_events", { days: 2 }, ctx))
    expect(requests[1]?.query.get("end")).toBe(
      new Date(NOW + 48 * HOUR).toISOString()
    )
    expect(result["events"]).toEqual([
      {
        start: new Date(NOW + HOUR).toISOString(),
        end: new Date(NOW + 2 * HOUR).toISOString(),
        withheld: true,
      },
      {
        id: `e${String(NOW + 3 * HOUR)}`,
        calendarId: "c1",
        title: "Planning",
        start: new Date(NOW + 3 * HOUR).toISOString(),
        end: new Date(NOW + 4 * HOUR).toISOString(),
        allDay: false,
        place: "Room 4",
        calendar: "Work",
      },
    ])
    expect(JSON.stringify(result)).not.toContain("agenda notes")
  })

  it("invariant: gives no part of an event a password that its notes give away", async () => {
    const { context: ctx } = context({
      "/apple/calendars": () => ({
        status: 200,
        body: {
          calendars: [
            { id: "c1", title: "Cabin velvetharbor", writable: true },
          ],
        },
      }),
      "/apple/events": () => ({
        status: 200,
        body: {
          events: [
            event(NOW + HOUR, "Tell Ada velvetharbor", {
              location: "Room velvetharbor",
              notes: "The wifi password is velvetharbor for the cabin.",
            }),
          ],
        },
      }),
    })
    expect(
      value(await run("calendar_events", {}, ctx))["events"]
    ).toMatchObject([
      {
        title: "Tell Ada [hidden]",
        place: "Room [hidden]",
        calendar: "Cabin [hidden]",
      },
    ])
  })

  const withRules = (
    lines: { thing: string; see: number; hide: AccessHide[] }[],
    ...events: ReturnType<typeof event>[]
  ) => {
    const made = context({
      "/apple/calendars": () => ({
        status: 200,
        body: { calendars: [{ id: "c1", title: "Work", writable: true }] },
      }),
      "/apple/events": () => ({ status: 200, body: { events } }),
    })
    signedAccess(made.context.db, {
      lines: lines.map((line) => ({ party: "claude", ...line })),
    })
    return made
  }

  it.each([
    ["dates are hidden", 100, ["when" as const], 1, undefined],
    ["only that something is there is given", 5, [], 0, 1],
  ])(
    "invariant: finds the day of nothing by a shorter window where %s",
    async (_, see, hide, events, onlyCounted) => {
      const { context: ctx, requests } = withRules(
        [{ thing: "area:calendar", see, hide }],
        event(NOW + 90 * HOUR, "Planning")
      )
      const all = await run("calendar_events", {}, ctx)
      for (const days of [1, 3, 14])
        expect(await run("calendar_events", { days }, ctx)).toEqual(all)
      const ends = requests.flatMap((r) => r.query.get("end") ?? [])
      expect(new Set(ends)).toEqual(new Set(["2026-12-28T00:00:00.000Z"]))
      const answer = value(all)
      expect(Object.keys(answer)).not.toContain("to")
      expect(JSON.stringify(answer)).not.toContain("2026-12")
      expect(answer["events"]).toHaveLength(events)
      expect(answer["onlyCounted"]).toBe(onlyCounted)
    }
  )

  it("puts an event whose time is hidden after all the others", async () => {
    const [first, second, third] = [1, 2, 3].map((at) =>
      event(NOW + at * HOUR, `Planning ${String(at)}`)
    )
    if (!first || !second || !third) throw new Error("three events")
    const { context: ctx } = withRules(
      [
        { thing: "area:calendar", see: 100, hide: [] },
        { thing: `item:calendar:${second.id}`, see: 100, hide: ["when"] },
      ],
      third,
      second,
      first
    )
    const answer = value(await run("calendar_events", {}, ctx))
    expect(answer).not.toHaveProperty("from")
    expect(answer["events"]).toMatchObject([
      { title: "Planning 1" },
      { title: "Planning 3" },
      { title: "Planning 2", start: "[hidden]", end: "[hidden]" },
    ])
  })

  it("leaves flagged calendars out before capping how many are read", async () => {
    const flagged = Array.from({ length: 50 }, (_, i) => ({
      id: `f${String(i)}`,
      title: "Therapy session",
      writable: true,
    }))
    const { context: ctx, requests } = context({
      "/apple/calendars": () => ({
        status: 200,
        body: {
          calendars: [...flagged, { id: "c1", title: "Work", writable: true }],
        },
      }),
      "/apple/events": () => ({
        status: 200,
        body: { events: [event(NOW + HOUR, "Planning")] },
      }),
    })
    const result = value(await run("calendar_events", { days: 1 }, ctx))
    expect(
      requests
        .filter((r) => r.path === "/apple/events")
        .map((r) => r.query.get("calendarId"))
    ).toEqual(["c1"])
    expect(result["events"]).toMatchObject([
      { title: "Planning", calendar: "Work" },
    ])
  })

  it("refuses more than 14 days", async () => {
    const { context: ctx } = context()
    await expect(run("calendar_events", { days: 15 }, ctx)).rejects.toThrow(
      ArgumentError
    )
  })
})

describe("reminders_list", () => {
  it("lists open reminders without notes and withholds flagged ones", async () => {
    const reminder = (id: string, title: string, completed = false) => ({
      id,
      listId: "l1",
      title,
      notes: "hidden notes",
      due: null,
      completed,
      completedAt: null,
      modifiedAt: new Date(NOW).toISOString(),
    })
    const { context: ctx } = context({
      "/apple/reminder-lists": () => ({
        status: 200,
        body: { calendars: [{ id: "l1", title: "Errands", writable: true }] },
      }),
      "/apple/reminders": () => ({
        status: 200,
        body: {
          reminders: [
            reminder("r1", "Buy milk"),
            reminder("r2", "Pick up prescription"),
            reminder("r3", "Done thing", true),
          ],
        },
      }),
    })
    const result = value(await run("reminders_list", {}, ctx))
    expect(result).toEqual({
      lists: [{ id: "l1", title: "Errands" }],
      reminders: [
        {
          id: "r1",
          title: "Buy milk",
          due: null,
          list: "Errands",
          listId: "l1",
        },
        { id: "r2", withheld: true },
      ],
    })
    expect(JSON.stringify(result)).not.toContain("hidden notes")
  })
})

describe("proposals", () => {
  it("holds a to-do for the owner while changes ask each time, even one the same kind may run", async () => {
    const { context: ctx, notified } = context()
    const result = value(
      await run(
        "propose_things_todo",
        { title: "Book flights", when: "tomorrow", tags: ["travel"] },
        ctx
      )
    )
    expect(result["state"]).toBe("pending")
    const id = String(result["proposalId"])
    expect(intentStatus(ctx.db, id)).toEqual({
      state: "pending",
      tier: "approval",
    })
    const row = ctx.db
      .prepare("SELECT origin, rationale FROM intents WHERE id = ?")
      .get(id)
    expect(row).toMatchObject({
      origin: "reactive",
      rationale: proposedBy("claude"),
    })
    expect(notified()).toBe(1)
    expect(auditRows(ctx.db).map((r) => r.action)).toContain(
      "intent.remote_proposed"
    )
  })

  it("runs one at once where the owner lets eido run these without asking", async () => {
    const { context: ctx, notified } = context()
    openRules(ctx.db, 2)
    const ran: string[] = []
    const result = value(
      await run(
        "propose_things_todo",
        { title: "Book flights" },
        {
          ...ctx,
          execute: (id) => {
            ran.push(id)
            return Promise.resolve({ ok: true })
          },
        }
      )
    )
    const id = String(result["proposalId"])
    expect(ran).toEqual([id])
    expect(intentStatus(ctx.db, id)?.tier).toBe("auto")
    expect(notified()).toBe(0)
    const actions = auditRows(ctx.db).map((r) => r.action)
    expect(actions).toContain("intent.remote_auto")
  })

  it("still waits when only proposals are open to the party, whatever can run them", async () => {
    const { context: ctx } = context(todoRoutes("t1"))
    const ran: string[] = []
    const result = value(
      await run(
        "propose_things_complete",
        { id: "t1" },
        {
          ...ctx,
          execute: (id) => {
            ran.push(id)
            return Promise.resolve({ ok: true })
          },
        }
      )
    )
    expect(result["state"]).toBe("pending")
    expect(ran).toEqual([])
  })

  it("checks arguments before proposing", async () => {
    const { context: ctx } = context()
    await expect(
      run("propose_things_schedule", { id: "t1", when: "next week" }, ctx)
    ).rejects.toThrow(/today, tomorrow, someday or YYYY-MM-DD/)
    await expect(
      run("propose_things_todo", { title: "x", tags: [1] }, ctx)
    ).rejects.toThrow(ArgumentError)
    await expect(
      run(
        "propose_reminder",
        { listId: "l1", title: "x", due: "next tuesday around ten" },
        ctx
      )
    ).rejects.toThrow(/ISO 8601/)
    await expect(run("propose_things_todo", {}, ctx)).rejects.toThrow(
      /title is required/
    )
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
  })

  it("passes on a refusal from policy", async () => {
    const { context: ctx } = context(REMINDER_ROUTES)
    // The fixture pins no Apple connector, so policy refuses the reminder.
    const result = await run(
      "propose_reminder",
      { listId: "l1", title: "Water plants" },
      ctx
    )
    expect(result.outcome).toBe("refused")
  })
})

describe("failure paths and limits", () => {
  const calendars = () => ({
    status: 200,
    body: { calendars: [{ id: "c1", title: "Work", writable: true }] },
  })

  it("passes on the gate's own message, or its status when there is none", async () => {
    const { context: ctx } = context({
      "/apple/calendars": () => ({ status: 503, body: "locked" }),
    })
    expect(await run("calendar_busy", {}, ctx)).toEqual({
      outcome: "failed",
      message: "the gate answered 503",
    })
  })

  it("fails on a calendar list or an event list that is not one", async () => {
    const badCalendars = context({
      "/apple/calendars": () => ({ status: 200, body: { nope: true } }),
    })
    expect((await run("calendar_busy", {}, badCalendars.context)).outcome).toBe(
      "failed"
    )
    const eventsFail = context({
      "/apple/calendars": calendars,
      "/apple/events": () => ({
        status: 500,
        body: { code: "x", message: "EventKit is off" },
      }),
    })
    expect(await run("calendar_busy", {}, eventsFail.context)).toEqual({
      outcome: "failed",
      message: "EventKit is off",
    })
    const eventsBad = context({
      "/apple/calendars": calendars,
      "/apple/events": () => ({ status: 200, body: { events: "no" } }),
    })
    expect((await run("calendar_busy", {}, eventsBad.context)).outcome).toBe(
      "failed"
    )
  })

  it("fails on each reminders step that does not answer as expected", async () => {
    const lists = () => ({
      status: 200,
      body: { calendars: [{ id: "l1", title: "Errands", writable: true }] },
    })
    const cases: Record<string, Route>[] = [
      { "/apple/reminder-lists": () => ({ status: 500, body: {} }) },
      { "/apple/reminder-lists": () => ({ status: 200, body: [] }) },
      {
        "/apple/reminder-lists": lists,
        "/apple/reminders": () => ({ status: 500, body: {} }),
      },
      {
        "/apple/reminder-lists": lists,
        "/apple/reminders": () => ({ status: 200, body: { reminders: 1 } }),
      },
    ]
    for (const routes of cases) {
      current?.cleanup()
      const { context: ctx } = context(routes)
      expect((await run("reminders_list", {}, ctx)).outcome).toBe("failed")
    }
  })

  it("caps long lists and says how many it left out", async () => {
    const items = Array.from({ length: 205 }, (_, i) =>
      todo(`t${String(i)}`, `Task ${String(i)}`)
    )
    const { context: ctx } = context({
      "/things/lists/Today": () => ({ status: 200, body: { items } }),
    })
    const result = value(await run("things_list", {}, ctx))
    expect(result["truncated"]).toBe(5)
    expect(result["items"]).toHaveLength(200)
  })

  it("asks for seven days of deadlines when none are given", async () => {
    const { context: ctx, requests } = context({
      "/things/lists/deadline": () => ({ status: 200, body: { items: [] } }),
    })
    value(await run("things_due", {}, ctx))
    expect(requests.at(-1)?.query.get("daysAhead")).toBe("7")
  })

  it("carries every optional field of a to-do into its proposal", async () => {
    const { context: ctx } = context()
    const result = value(
      await run(
        "propose_things_todo",
        {
          title: "Renew registration",
          notes: "plate and VIN",
          when: "2026-12-20",
          deadline: "2026-12-31",
          tags: ["car"],
        },
        ctx
      )
    )
    const row = ctx.db
      .prepare("SELECT payload_json FROM intents WHERE id = ?")
      .get(String(result["proposalId"]))
    expect(JSON.stringify(row)).toContain("plate and VIN")
    expect(JSON.stringify(row)).toContain("2026-12-31")
  })

  it("proposes scheduling and completing a to-do, and completing a reminder", async () => {
    const { context: ctx } = context({
      ...todoRoutes("t1"),
      ...REMINDER_ROUTES,
    })
    expect(
      value(
        await run("propose_things_schedule", { id: "t1", when: "today" }, ctx)
      )["state"]
    ).toBe("pending")
    expect(
      value(await run("propose_things_complete", { id: "t1" }, ctx))["state"]
    ).toBe("pending")
    expect(
      (await run("propose_reminder_complete", { id: "r1" }, ctx)).outcome
    ).toBe("refused")
    expect(
      (
        await run(
          "propose_reminder",
          {
            listId: "l1",
            title: "Call the vet",
            notes: "about the checkup",
            due: "2026-12-14T09:00:00-10:00",
          },
          ctx
        )
      ).outcome
    ).toBe("refused")
  })
})

describe("calendar_list and event proposals", () => {
  const calendars = () => ({
    status: 200,
    body: {
      calendars: [
        { id: "c1", title: "Work", writable: true },
        { id: "c2", title: "Holidays", writable: false },
        { id: "c3", title: "Therapy session", writable: true },
      ],
    },
  })

  const event = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    calendarId: "c1",
    title: "Planning",
    start: new Date(NOW + HOUR).toISOString(),
    end: new Date(NOW + 2 * HOUR).toISOString(),
    allDay: false,
    location: "Room 4",
    notes: "agenda notes",
    hasAttendees: false,
    recurring: false,
    modifiedAt: new Date(NOW).toISOString(),
    ...extra,
  })

  const events =
    (...list: ReturnType<typeof event>[]) =>
    () => ({
      status: 200,
      body: { events: list },
    })

  function payload(ctx: AssistantContext, id: unknown): unknown {
    const row = ctx.db
      .prepare("SELECT kind, payload_json FROM intents WHERE id = ?")
      .get(String(id))
    if (!isRow(row)) throw new Error("no intent row")
    const parsed: unknown = JSON.parse(row.payload_json)
    return { kind: row.kind, payload: parsed }
  }

  function isRow(row: unknown): row is { kind: string; payload_json: string } {
    return (
      typeof row === "object" &&
      row !== null &&
      "kind" in row &&
      "payload_json" in row &&
      typeof row.payload_json === "string"
    )
  }

  function intentCount(ctx: AssistantContext): unknown {
    return ctx.db.prepare("SELECT COUNT(*) AS n FROM intents").get()
  }

  const FIXED = {
    outcome: "refused",
    message:
      "that event cannot be changed through this connector: it may repeat, have guests, hold something eido cannot carry over, or not say when it last changed",
  }

  it("lists calendars with ids and leaves a flagged calendar out", async () => {
    const { context: ctx } = context({ "/apple/calendars": calendars })
    expect(value(await run("calendar_list", {}, ctx))).toEqual({
      calendars: [
        { id: "c1", title: "Work", writable: true },
        { id: "c2", title: "Holidays", writable: false },
      ],
    })
  })

  it("passes on a calendar read failure and refuses arguments", async () => {
    const { context: ctx } = context({
      "/apple/calendars": () => ({ status: 200, body: { nope: true } }),
    })
    expect(await run("calendar_list", {}, ctx)).toEqual({
      outcome: "failed",
      message: "Calendar returned an unexpected list",
    })
    await expect(run("calendar_list", { all: true }, ctx)).rejects.toThrow(
      /unexpected argument all/
    )
  })

  it("proposes an event that waits for the passkey even where the rest may run", async () => {
    const { context: ctx, notified } = context(
      { "/apple/calendars": calendars },
      withApple()
    )
    openRules(ctx.db, 2)
    const ran: string[] = []
    const result = value(
      await run(
        "propose_calendar_event",
        {
          calendarId: "c1",
          title: "Dentist",
          start: "2026-12-14T09:00:00-10:00",
          end: "2026-12-14T10:00:00-10:00",
          location: "Main St",
        },
        {
          ...ctx,
          execute: (id) => {
            ran.push(id)
            return Promise.resolve({ ok: true })
          },
        }
      )
    )
    expect(result["state"]).toBe("pending")
    expect(ran).toEqual([])
    expect(notified()).toBe(1)
    expect(
      ctx.db
        .prepare("SELECT origin, rationale FROM intents WHERE id = ?")
        .get(String(result["proposalId"]))
    ).toMatchObject({
      origin: "reactive",
      rationale: proposedBy("claude"),
    })
    expect(payload(ctx, result["proposalId"])).toMatchObject({
      kind: "apple.event_create",
      payload: {
        args: {
          calendarId: "c1",
          title: "Dentist",
          start: "2026-12-14T09:00:00-10:00",
          end: "2026-12-14T10:00:00-10:00",
          allDay: false,
          location: "Main St",
        },
      },
    })
  })

  it("refuses an event in a calendar that is unknown, flagged or read-only", async () => {
    const { context: ctx } = context(
      { "/apple/calendars": calendars },
      withApple()
    )
    const attempt = (calendarId: string) =>
      run(
        "propose_calendar_event",
        {
          calendarId,
          title: "Dentist",
          start: "2026-12-14T09:00:00Z",
          end: "2026-12-14T10:00:00Z",
        },
        ctx
      )
    const unknown = {
      outcome: "refused",
      message:
        "eido has no calendar with that id; use an id from calendar_list",
    }
    expect(await attempt("c9")).toEqual(unknown)
    expect(await attempt("c3")).toEqual(unknown)
    expect(await attempt("c2")).toEqual({
      outcome: "refused",
      message: "that calendar is read-only",
    })
    expect(intentCount(ctx)).toEqual({ n: 0 })
  })

  it("checks event arguments before reading the calendar", async () => {
    const { context: ctx, requests } = context()
    const base = {
      calendarId: "c1",
      title: "Dentist",
      start: "2026-12-14T09:00:00Z",
      end: "2026-12-14T10:00:00Z",
    }
    await expect(
      run("propose_calendar_event", { ...base, start: undefined }, ctx)
    ).rejects.toThrow(/start is required/)
    await expect(
      run("propose_calendar_event", { ...base, end: undefined }, ctx)
    ).rejects.toThrow(/end is required/)
    await expect(
      run("propose_calendar_event", { ...base, start: "tomorrow at nine" }, ctx)
    ).rejects.toThrow(/ISO 8601/)
    await expect(
      run(
        "propose_calendar_event",
        { ...base, start: "2026-02-31T25:00:00Z" },
        ctx
      )
    ).rejects.toThrow(/start is not a real date and time/)
    await expect(
      run("propose_calendar_event", { ...base, allDay: "yes" }, ctx)
    ).rejects.toThrow(/allDay must be true or false/)
    await expect(
      run("propose_calendar_event", { ...base, guests: ["x"] }, ctx)
    ).rejects.toThrow(/unexpected argument guests/)
    expect(requests).toEqual([])
  })

  it("passes on a calendar read failure before proposing", async () => {
    const { context: ctx } = context({
      "/apple/calendars": () => ({ status: 503, body: "locked" }),
    })
    const result = await run(
      "propose_calendar_event",
      {
        calendarId: "c1",
        title: "Dentist",
        start: "2026-12-14T09:00:00Z",
        end: "2026-12-14T10:00:00Z",
      },
      ctx
    )
    expect(result.outcome).toBe("failed")
    expect(intentCount(ctx)).toEqual({ n: 0 })
  })

  it("proposes an update that keeps what is left out, including the unseen notes", async () => {
    const { context: ctx, requests } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(event("e1"), event("e2", { title: "Other" })),
      },
      withApple()
    )
    const result = value(
      await run(
        "propose_calendar_event_update",
        {
          id: "e1",
          calendarId: "c1",
          title: "Planning (moved)",
          start: "2026-12-12T14:00:00Z",
          end: "2026-12-12T15:00:00Z",
        },
        ctx
      )
    )
    expect(result["state"]).toBe("pending")
    const eventsRead = requests.find((r) => r.path === "/apple/events")
    expect(eventsRead?.query.get("calendarId")).toBe("c1")
    expect(eventsRead?.query.get("start")).toBe("2026-12-07T00:00:00.000Z")
    expect(eventsRead?.query.get("end")).toBe("2026-12-28T00:00:00.000Z")
    expect(payload(ctx, result["proposalId"])).toMatchObject({
      kind: "apple.event_update",
      payload: {
        args: {
          id: "e1",
          calendarId: "c1",
          title: "Planning (moved)",
          start: "2026-12-12T14:00:00Z",
          end: "2026-12-12T15:00:00Z",
          allDay: false,
          location: "Room 4",
          notes: "agenda notes",
          modifiedAt: new Date(NOW).toISOString(),
        },
      },
    })
  })

  it("refuses an update when Calendar does not say when the event last changed", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(event("e1", { modifiedAt: null })),
      },
      withApple()
    )
    expect(
      await run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1", title: "Moved" },
        ctx
      )
    ).toEqual(FIXED)
    expect(intentCount(ctx)).toEqual({ n: 0 })
  })

  it("invariant: a new time beside a hidden one has to be whole, and is refused in the same words whatever it is", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(event("e1")),
      },
      withApple()
    )
    openRules(ctx.db, 1, { hide: ["when"] })
    const change = (args: Record<string, unknown>) =>
      run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1", ...args },
        ctx
      )
    const times = [-48, 0.5, 1.5, 3, 400].map((hours) =>
      new Date(NOW + hours * HOUR).toISOString()
    )
    const partly = [
      ...times.flatMap((time) => [
        { start: time },
        { end: time },
        { start: time, allDay: true },
      ]),
      { allDay: true },
      { allDay: false },
    ]
    const [first, ...rest] = await Promise.all(partly.map(change))
    expect(first).toMatchObject({
      outcome: "refused",
      message: expect.stringContaining("both start and end") as string,
    })
    for (const answer of rest) expect(answer).toEqual(first)
    expect(intentCount(ctx)).toEqual({ n: 0 })

    const [start, end] = ["2026-12-20T09:00:00Z", "2026-12-20T10:00:00Z"]
    const whole = value(await change({ start, end }))
    expect(payload(ctx, whole["proposalId"])).toMatchObject({
      payload: { args: { start, end, allDay: false, title: "Planning" } },
    })
    // Its own two times are all that is compared.
    expect(await change({ start: end, end: start })).toMatchObject({
      message: expect.stringContaining("later than start") as string,
    })
    // The time stays out of every answer, and a guess at it is no repeat.
    const kept = value(await change({ title: "Planting" }))
    const { start: was, end: until } = event("e1")
    const guessed = value(
      await change({ title: "Planting", start: was, end: until })
    )
    expect(guessed).toEqual({
      ...kept,
      proposalId: expect.any(String) as string,
    })
    expect(guessed["proposalId"]).not.toBe(kept["proposalId"])
    expect(await change({ location: "Room 4" })).toMatchObject({
      message: expect.stringContaining("is hidden from you") as string,
    })
  })

  it("says why no better than its view does when what an event holds cannot be carried over", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(
          event("same", { end: new Date(NOW + HOUR).toISOString() })
        ),
      },
      withApple()
    )
    const change = () =>
      run(
        "propose_calendar_event_update",
        { id: "same", calendarId: "c1", title: "Moved" },
        ctx
      )
    expect(await change()).toMatchObject({
      message: expect.stringContaining("later than start") as string,
    })
    openRules(ctx.db, 1, { hide: ["when"] })
    expect(await change()).toEqual(FIXED)
  })

  it("takes a new place and keeps an event without place or notes bare", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(
          event("e1", {
            location: null,
            notes: null,
            allDay: true,
            start: "2026-12-13T00:00:00Z",
            end: "2026-12-14T00:00:00Z",
          })
        ),
      },
      withApple()
    )
    const bare = value(
      await run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1" },
        ctx
      )
    )
    const bareArgs = payload(ctx, bare["proposalId"])
    expect(JSON.stringify(bareArgs)).not.toMatch(/location|notes/)
    expect(bareArgs).toMatchObject({ payload: { args: { allDay: true } } })
    const placed = value(
      await run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1", location: "Cafe", allDay: false },
        ctx
      )
    )
    expect(payload(ctx, placed["proposalId"])).toMatchObject({
      payload: { args: { location: "Cafe", allDay: false, title: "Planning" } },
    })
  })

  describe("invariant: says nothing of what the owner hides in the event", () => {
    const changed = async (
      own: Record<string, unknown>,
      args: Record<string, unknown>,
      hide: AccessHide[] = ["when"]
    ) => {
      const { context: ctx } = context(
        {
          "/apple/calendars": calendars,
          "/apple/events": events(event("e1", own)),
        },
        withApple()
      )
      signedAccess(ctx.db, {
        lines: [
          { party: "claude", thing: "area:calendar", see: 100, hide, act: 1 },
        ],
      })
      const all = { id: "e1", calendarId: "c1", ...args }
      try {
        const result = await run("propose_calendar_event_update", all, ctx)
        return result.outcome === "ok" ? "ok" : result
      } catch (error) {
        return error instanceof ArgumentError ? error.message : error
      } finally {
        current?.cleanup()
        current = undefined
      }
    }

    it("not whether a time is before or after the one that is there", async () => {
      const [start, end] = ["2026-12-12T14:00:00Z", "2026-12-12T15:00:00Z"]
      const both =
        "the time of that event is hidden from you, so a new one needs both start and end, and allDay for an all-day event"
      for (const args of [{ start }, { end }, { allDay: true }])
        expect(await changed({}, args)).toEqual({
          outcome: "refused",
          message: both,
        })
      expect(await changed({}, { start, end })).toBe("ok")
      expect(await changed({}, { title: "Lunch" })).toBe("ok")
      expect(await changed({}, { start: end, end: start }, [])).toMatchObject({
        outcome: "refused",
      })
    })

    it("not what its place looks like", async () => {
      const hidden = {
        outcome: "refused",
        message:
          "part of what this would replace is hidden from you, so it cannot be replaced; leave that field out",
      }
      const location = "Cafe"
      expect(
        await changed({ location: "Lunch in Lincoln" }, { location })
      ).toEqual(hidden)
      expect(await changed({ location: "the office" }, { location })).toEqual(
        hidden
      )
      expect(await changed({ location: null }, { location })).toBe("ok")
      expect(await changed({}, { location }, [])).toBe("ok")
    })

    it("not which text of it is too long", async () => {
      const refused = {
        outcome: "refused",
        message:
          "that event cannot be changed through this connector: it may repeat, have guests, hold something eido cannot carry over, or not say when it last changed",
      }
      for (const own of [
        { title: "x".repeat(201) },
        { title: "" },
        { location: "x".repeat(501) },
      ])
        expect(await changed(own, { allDay: false }, ["people"])).toEqual(
          refused
        )
    })
  })

  it("refuses to change a missing, flagged, repeating or shared event", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": events(
          event("flagged", { title: "Therapy session" }),
          event("flagged-place", { location: "Oncology clinic" }),
          event("repeat", { recurring: true }),
          event("shared", { hasAttendees: true })
        ),
      },
      withApple()
    )
    const attempt = (id: string) =>
      run("propose_calendar_event_update", { id, calendarId: "c1" }, ctx)
    const missing = {
      outcome: "refused",
      message:
        "eido found no event for you with that id in that calendar over the next 14 days; use the ids from calendar_events",
    }
    expect(await attempt("gone")).toEqual(missing)
    expect(await attempt("flagged")).toEqual(missing)
    // Which of the reasons it is would say something its view does not.
    for (const id of ["repeat", "shared"])
      expect(await attempt(id)).toEqual(FIXED)
    expect(intentCount(ctx)).toEqual({ n: 0 })
  })

  it("refuses an update in a read-only calendar", async () => {
    const { context: ctx } = context({
      "/apple/calendars": calendars,
      "/apple/events": events(event("e1")),
    })
    expect(
      await run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c2" },
        ctx
      )
    ).toEqual({ outcome: "refused", message: "that calendar is read-only" })
  })

  it("invariant: the id of a repeating event says nothing, and is enough to refuse a change to it", async () => {
    const { context: ctx } = context(
      {
        "/apple/calendars": calendars,
        "/apple/events": (request) => ({
          status: 200,
          body: {
            events:
              request.query.get("calendarId") === "c1"
                ? [
                    event("recurrence:AB12:2026-12-12T11:00:00Z", {
                      recurring: true,
                    }),
                    event("recurrence:AB12:2026-12-13T11:00:00Z", {
                      recurring: true,
                    }),
                  ]
                : [],
          },
        }),
      },
      withApple()
    )
    openRules(ctx.db, 1, { hide: ["when"] })
    const told = JSON.stringify(await run("calendar_events", {}, ctx))
    expect(told).not.toMatch(/AB12|T11:00/)
    const ids = [...told.matchAll(/"id":"(repeats-[0-9a-f]{32})"/g)].map(
      ([, id]) => id
    )
    expect(new Set(ids).size).toBe(2)
    const change = (id: unknown) =>
      run(
        "propose_calendar_event_update",
        { id, calendarId: "c1", title: "Planting" },
        ctx
      )
    expect(await change(ids[0])).toEqual(FIXED)
    // The real one is no way in: a guess at the time would say whether it is right.
    expect(await change("recurrence:AB12:2026-12-12T11:00:00Z")).toEqual(
      await change("recurrence:AB12:2026-12-12T12:00:00Z")
    )
  })

  it("passes on an event read that fails or is not a list", async () => {
    for (const route of [
      () => ({ status: 500, body: { message: "EventKit locked" } }),
      () => ({ status: 200, body: { events: "no" } }),
    ]) {
      const { context: ctx } = context({
        "/apple/calendars": calendars,
        "/apple/events": route,
      })
      const result = await run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1" },
        ctx
      )
      expect(result.outcome).toBe("failed")
      current?.cleanup()
      current = undefined
    }
  })

  it("checks update arguments before reading the calendar", async () => {
    const { context: ctx, requests } = context()
    await expect(
      run("propose_calendar_event_update", { calendarId: "c1" }, ctx)
    ).rejects.toThrow(/id is required/)
    await expect(
      run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1", notes: "x" },
        ctx
      )
    ).rejects.toThrow(/unexpected argument notes/)
    await expect(
      run(
        "propose_calendar_event_update",
        { id: "e1", calendarId: "c1", end: "soon" },
        ctx
      )
    ).rejects.toThrow(/ISO 8601/)
    expect(requests).toEqual([])
  })
})

const todoProposal = async (
  ctx: AssistantContext,
  title = "Book flights"
): Promise<string> =>
  String(value(await run("propose_things_todo", { title }, ctx))["proposalId"])

const statuses = async (ctx: AssistantContext, ...proposalIds: string[]) =>
  value(await run("proposal_status", { proposalIds }, ctx))["proposals"]

describe("proposal_status", () => {
  it("follows each of the assistant's proposals through the owner's decision, with codes only", async () => {
    const { context: ctx } = context()
    const waiting = await todoProposal(ctx, "Waiting")
    const rejected = await todoProposal(ctx, "Rejected")
    const done = await todoProposal(ctx, "Done")
    const broken = await todoProposal(ctx, "Broken")
    decidePending(ctx.db, rejected, "rejected", "approver", {
      reason: "not_needed",
    })
    for (const id of [done, broken])
      decidePending(ctx.db, id, "approved", "approver")
    transition(ctx.db, done, "executed", "executor")
    transition(ctx.db, broken, "failed", "executor", "Upstream said: Waiting")
    expect(await statuses(ctx, waiting, rejected, done, broken)).toEqual([
      {
        proposalId: waiting,
        state: "pending",
        lapsesAt: expect.any(String) as string,
      },
      { proposalId: rejected, state: "rejected", reason: "not_needed" },
      { proposalId: done, state: "executed" },
      // Text that is not a code never leaves the gate.
      { proposalId: broken, state: "failed" },
    ])
  })

  it("reports an edited proposal as the one that replaced it", async () => {
    const { context: ctx } = context(todoRoutes("t1"))
    // A kind policy already holds for approval: an edit must not change the tier.
    const original = String(
      value(await run("propose_things_complete", { id: "t1" }, ctx))[
        "proposalId"
      ]
    )
    const edited = editIntent(
      ctx.db,
      ctx.policy,
      original,
      { kind: "things.complete_todo", args: { id: "t2" } },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    decidePending(ctx.db, edited.intentId, "approved", "approver")
    expect(await statuses(ctx, original)).toEqual([
      { proposalId: original, state: "approved", edited: true },
    ])
  })

  it("answers for an intent it did not propose exactly as for one that does not exist", async () => {
    const { context: ctx } = context()
    await todoProposal(ctx)
    const local = propose(ctx.db, ctx.policy, {
      intent: { kind: "things.complete_todo", args: { id: "t1" } },
      origin: "reactive",
      // The note on the card is not what marks a proposal as the assistant's.
      rationale: proposedBy("claude"),
    })
    if (!local.ok) throw new Error(local.code)
    expect(await statuses(ctx, local.intentId, "no-such-id")).toEqual([
      { proposalId: local.intentId, state: "unknown" },
      { proposalId: "no-such-id", state: "unknown" },
    ])
  })

  it("needs at least one id", async () => {
    const { context: ctx } = context()
    await expect(run("proposal_status", {}, ctx)).rejects.toThrow(
      /proposalIds is required/
    )
    await expect(
      run("proposal_status", { proposalIds: [] }, ctx)
    ).rejects.toThrow(/proposalIds is required/)
  })
})

describe("a repeated proposal", () => {
  it("returns the one already waiting and does not notify again", async () => {
    const { context: ctx, notified } = context()
    const first = await todoProposal(ctx)
    expect(
      value(await run("propose_things_todo", { title: "Book flights" }, ctx))
    ).toMatchObject({ proposalId: first, state: "pending", duplicate: true })
    expect(notified()).toBe(1)
    expect(await todoProposal(ctx, "Book a hotel")).not.toBe(first)
    expect(notified()).toBe(2)
  })

  it("queues again once the first is decided", async () => {
    const { context: ctx } = context()
    const first = await todoProposal(ctx)
    decidePending(ctx.db, first, "rejected", "approver")
    expect(await todoProposal(ctx)).not.toBe(first)
  })

  it("does not answer with an identical intent eido itself queued", async () => {
    const { context: ctx } = context(todoRoutes("t1"))
    const local = propose(ctx.db, ctx.policy, {
      intent: { kind: "things.complete_todo", args: { id: "t1" } },
      origin: "reactive",
    })
    if (!local.ok) throw new Error(local.code)
    const remote = value(
      await run("propose_things_complete", { id: "t1" }, ctx)
    )
    expect(remote["proposalId"]).not.toBe(local.intentId)
    expect(remote).not.toHaveProperty("duplicate")
  })
})

describe("a slow run that asks nobody", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("stops waiting and says to check proposal_status", async () => {
    vi.useFakeTimers()
    const { context: ctx } = context()
    openRules(ctx.db, 2)
    let answered: ToolResult | undefined
    void run(
      "propose_things_todo",
      { title: "Book flights" },
      {
        ...ctx,
        execute: () => new Promise(() => undefined),
      }
    ).then((result) => {
      answered = result
    })
    await vi.advanceTimersByTimeAsync(RUN_WAIT_MS - 1)
    expect(answered).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    if (answered === undefined) throw new Error("still waiting")
    expect(value(answered)["state"]).toBe("approved")
    expect(value(answered)["next"]).toContain("proposal_status")
    expect(RUN_WAIT_MS).toBeLessThan(60_000)
  })
})

describe("a to-do in a project with a checklist", () => {
  it("carries project or area and the checklist into the intent", async () => {
    const { context: ctx } = context(THINGS_ROUTES)
    const payloadOf = async (args: Record<string, unknown>) => {
      const id = value(await run("propose_things_todo", args, ctx))[
        "proposalId"
      ]
      const row = ctx.db
        .prepare("SELECT payload_json FROM intents WHERE id = ?")
        .get(String(id))
      return JSON.parse(String(row?.["payload_json"])) as unknown
    }
    expect(
      await payloadOf({ title: "Pack", project: "p1", checklist: ["Socks"] })
    ).toMatchObject({
      args: { title: "Pack", project: "p1", checklist: ["Socks"] },
    })
    expect(await payloadOf({ title: "Tidy", area: "a1" })).toMatchObject({
      args: { area: "a1" },
    })
  })

  it("refuses a project and an area together before anything is queued", async () => {
    const { context: ctx } = context()
    await expect(
      run(
        "propose_things_todo",
        { title: "Pack", project: "p1", area: "a1" },
        ctx
      )
    ).rejects.toThrow(/project or an area, not both/)
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
  })
})

describe("what a proposal names, when the party is not shown it", () => {
  it("invariant: a to-do goes in no project or area that is closed, as in none that is not there", async () => {
    const { context: ctx } = context(THINGS_ROUTES)
    const into = (place: Record<string, string>) =>
      run("propose_things_todo", { title: "Rake", ...place }, ctx)
    for (const [key, known, ...closed] of [
      ["project", "p1", "p2", "p3"],
      ["area", "a1", "a2"],
    ] as const) {
      expect((await into({ [key]: known })).outcome).toBe("ok")
      const gone = await into({ [key]: "gone" })
      expect(gone.outcome).toBe("refused")
      for (const id of closed) expect(await into({ [key]: id })).toEqual(gone)
    }
    // At who and when no area is named to them, so none is theirs to name.
    openRules(ctx.db, 1, { see: 15, hide: [] })
    expect(await into({ area: "a1" })).toEqual(await into({ area: "gone" }))
  })

  it("invariant: a reminder goes in no list that is held back, and none is done that they are not shown", async () => {
    const { context: ctx } = context(REMINDER_ROUTES, withApple())
    const inList = (listId: string) =>
      run("propose_reminder", { listId, title: "Rake" }, ctx)
    const done = (id: string) => run("propose_reminder_complete", { id }, ctx)
    expect((await inList("l1")).outcome).toBe("ok")
    expect(await inList("l2")).toEqual(await inList("gone"))
    expect((await inList("gone")).outcome).toBe("refused")
    expect((await done("r1")).outcome).toBe("ok")
    const gone = await done("gone")
    expect(gone.outcome).toBe("refused")
    // Withheld for its title, finished, and withheld for its list.
    for (const id of ["r2", "r3", "r4"]) expect(await done(id)).toEqual(gone)
    signedAccess(ctx.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 1 },
        { party: "claude", thing: "item:todos:r1", see: 0, hide: [], act: 0 },
      ],
    })
    expect(await done("r1")).toEqual(gone)
  })

  it("invariant: looks for a closed to-do as for one that is not there, with the same work", async () => {
    const { context: ctx, requests } = context(todoRoutes("t1"))
    signedAccess(ctx.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 1 },
        { party: "claude", thing: "item:todos:t1", see: 0, hide: [], act: 0 },
      ],
    })
    for (const [name, args] of [
      ["things_todo", {}],
      ["propose_things_complete", {}],
      ["propose_things_schedule", { when: "today" }],
      ["propose_things_update", { title: "Rake" }],
    ] as const) {
      const closed = await run(name, { id: "t1", ...args }, ctx)
      const asked = requests.splice(0)
      expect(asked.map(({ path }) => path)).toEqual([
        "/things/projects",
        "/things/areas",
        expect.stringMatching(/^\/things\/items\/[0-9a-f-]{36}$/) as string,
      ])
      expect(await run(name, { id: "gone", ...args }, ctx)).toEqual(closed)
      expect(requests.splice(0)).toHaveLength(asked.length)
      expect(closed.outcome).toBe("refused")
    }
  })
})

describe("reminder lists", () => {
  it("includes a list with no open reminders and leaves a flagged one out", async () => {
    const { context: ctx } = context({
      "/apple/reminder-lists": () => ({
        status: 200,
        body: {
          calendars: [
            { id: "l1", title: "Groceries", writable: true },
            { id: "l2", title: "Therapy session", writable: true },
          ],
        },
      }),
      "/apple/reminders": () => ({ status: 200, body: { reminders: [] } }),
    })
    expect(value(await run("reminders_list", {}, ctx))).toEqual({
      lists: [{ id: "l1", title: "Groceries" }],
      reminders: [],
    })
  })
})

/** The shipped Things manifest: its writes are reversible, so the rules can let them run. */
function shippedThings(): readonly ConnectorManifest[] {
  const things = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["things"])
  )
  if (!things.ok) throw new Error(things.errors.join("; "))
  return [things.value]
}

const THINGS_ROUTES: Record<string, Route> = {
  "/things/items/t1": () => ({ status: 200, body: todo("t1", "Buy stamps") }),
  "/things/projects": () => ({
    status: 200,
    body: {
      projects: [
        project("p1", "Garden", "open"),
        project("p2", "Old shed", "completed"),
        project("p3", "Therapy session", "open"),
      ],
    },
  }),
  "/things/areas": () => ({
    status: 200,
    body: { areas: [{ id: "a1", name: "Home" }] },
  }),
}

function project(id: string, name: string, status: string) {
  return {
    id,
    name,
    area: null,
    status,
    headings: [],
    todoCount: 0,
    notes: "",
    dueDate: null,
    activationDate: null,
    tags: [],
  }
}

const NEW_KINDS = [
  ["propose_things_update", { id: "t1", when: "today" }, "things.update_todo"],
  ["propose_things_cancel", { id: "t1" }, "things.cancel_todo"],
  ["propose_things_project", { title: "Fix the fence" }, "things.add_project"],
] as const

/** A Things context whose owner lets changes to to-dos run without asking. */
function autoThings(routes: Record<string, Route> = THINGS_ROUTES) {
  const made = context(routes, shippedThings())
  const s = current
  if (s === undefined) throw new Error("no setup")
  openRules(s.db, 2)
  return made
}

function payload(ctx: AssistantContext, result: ToolResult): unknown {
  const row = ctx.db
    .prepare("SELECT payload_json FROM intents WHERE id = ?")
    .get(String(value(result)["proposalId"]))
  return JSON.parse(String(row?.["payload_json"]))
}

function queued(ctx: AssistantContext): unknown {
  return ctx.db.prepare("SELECT COUNT(*) AS n FROM intents").get()?.["n"]
}

describe("the Things update, cancel and project proposals", () => {
  it.each(NEW_KINDS)(
    "%s waits for the owner while changes ask each time",
    async (name, args, kind) => {
      const { context: ctx } = autoThings()
      openRules(ctx.db, 1)
      const ran: string[] = []
      const result = value(
        await run(name, args, {
          ...ctx,
          execute: (id) => Promise.resolve(ran.push(id)),
        })
      )
      expect(result["state"]).toBe("pending")
      expect(ran).toEqual([])
      expect(pendingIntents(ctx.db).map((i) => i.kind)).toEqual([kind])
    }
  )

  it.each(NEW_KINDS)(
    "%s runs where the owner allows it",
    async (name, args) => {
      const { context: ctx } = autoThings()
      const executor = createExecutor(
        ctx.db,
        THINGS_WRITERS,
        createThingsTransport(() => Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7"))
      )
      const result = value(
        await run(name, args, {
          ...ctx,
          execute: (id) => executor.execute(id),
        })
      )
      expect(result["state"]).toBe("executed")
      expect(result["next"]).toBe(
        "Done without asking, as the owner's rules allow."
      )
    }
  )

  it("lists the three only while the Things connector is on", () => {
    context({}, shippedThings())
    const s = current
    if (s === undefined) throw new Error("no setup")
    const offered = () =>
      offeredTools(s.db, ["proposals"], {
        party: "claude",
        access: () => accessState(s.db),
      })
        .map((offer) => offer.tool.name)
        .filter((name) => NEW_KINDS.some(([tool]) => tool === name))
    expect(offered()).toEqual(NEW_KINDS.map(([tool]) => tool))
    s.db
      .prepare("UPDATE connectors SET enabled = 0 WHERE name = 'things'")
      .run()
    expect(offered()).toEqual([])
  })

  it("carries every field of an update and of a project into the intent", async () => {
    const { context: ctx } = context(THINGS_ROUTES)
    const fields = {
      title: "Buy more stamps",
      notes: "the blue ones",
      when: "2026-12-20",
      deadline: "2026-12-31",
      tags: ["errand"],
    }
    expect(
      payload(
        ctx,
        await run(
          "propose_things_update",
          { id: "t1", ...fields, project: "p1" },
          ctx
        )
      )
    ).toMatchObject({
      kind: "things.update_todo",
      args: { id: "t1", ...fields, project: "p1" },
    })
    expect(
      payload(
        ctx,
        await run("propose_things_update", { id: "t1", area: "a1" }, ctx)
      )
    ).toMatchObject({ args: { id: "t1", area: "a1" } })
    expect(
      payload(
        ctx,
        await run("propose_things_project", { ...fields, area: "a1" }, ctx)
      )
    ).toMatchObject({
      kind: "things.add_project",
      args: { ...fields, area: "a1" },
    })
    expect(
      payload(ctx, await run("propose_things_cancel", { id: "t1" }, ctx))
    ).toMatchObject({ kind: "things.cancel_todo", args: { id: "t1" } })
  })

  it("leaves what a to-do about passwords is filed under", async () => {
    const { context: ctx } = context({
      ...THINGS_ROUTES,
      "/things/items/t1": () => ({
        status: 200,
        body: todo("t1", "Clean up at home", {
          project: "Change passwords",
          area: "Home",
          notes: "Start with the bank, then the rest.",
        }),
      }),
    })
    expect(value(await run("things_todo", { id: "t1" }, ctx))).toMatchObject({
      title: "Clean up at home",
      project: "Change passwords",
      area: "Home",
    })
  })

  it.each([{ title: "Lock the cabin" }, { tags: ["home"] }])(
    "invariant: refuses to replace %j over a password that only the notes give away",
    async (changes) => {
      const item = todo("t1", "Tell Ada velvetharbor", {
        tags: ["velvetharbor"],
        notes: "The wifi password is velvetharbor for the cabin.",
      })
      const { context: ctx } = context({
        ...THINGS_ROUTES,
        "/things/items/t1": () => ({ status: 200, body: item }),
      })
      expect(
        await run("propose_things_update", { id: "t1", ...changes }, ctx)
      ).toMatchObject({
        outcome: "refused",
        message: expect.stringContaining("hidden from you") as string,
      })
      expect(queued(ctx)).toBe(0)
    }
  )

  it.each([
    ["no change", { id: "t1" }, /at least one change/],
    ["empty notes", { id: "t1", notes: "" }, /notes cannot be empty/],
    ["project and area", { id: "t1", project: "p1", area: "a1" }, /not both/],
    ["this evening", { id: "t1", when: "evening" }, /today, tomorrow/],
    ["a list", { id: "t1", list: "Today" }, /unexpected argument list/],
  ])("refuses an update with %s", async (_name, args, message) => {
    const { context: ctx } = context(THINGS_ROUTES)
    await expect(run("propose_things_update", args, ctx)).rejects.toThrow(
      message
    )
    expect(queued(ctx)).toBe(0)
  })

  it.each([
    ["a completed project", { project: "p2" }],
    ["a flagged project", { project: "p3" }],
    ["a project name", { project: "Garden" }],
    ["an unknown area", { area: "a9" }],
  ])(
    "refuses a move to %s, which Things would skip silently",
    async (_name, move) => {
      const { context: ctx } = context(THINGS_ROUTES)
      expect(
        (await run("propose_things_update", { id: "t1", ...move }, ctx)).outcome
      ).toBe("refused")
      expect(queued(ctx)).toBe(0)
    }
  )

  it("refuses a project in an unknown area, which Things would create outside it", async () => {
    const { context: ctx } = context(THINGS_ROUTES)
    expect(
      (
        await run(
          "propose_things_project",
          { title: "Fix the fence", area: "a9" },
          ctx
        )
      ).outcome
    ).toBe("refused")
    expect(queued(ctx)).toBe(0)
  })

  it.each([
    ["propose_things_update", { title: "Renamed" }],
    ["propose_things_schedule", { when: "today" }],
    ["propose_things_complete", {}],
    ["propose_things_cancel", {}],
  ])("%s keeps the id that Things has for it", async (name, change) => {
    const { context: ctx } = context({
      "/things/items/T1": () => ({ status: 200, body: todo("t1", "Stamps") }),
    })
    const { proposalId } = value(await run(name, { id: "T1", ...change }, ctx))
    const row = ctx.db
      .prepare("SELECT payload_json FROM intents WHERE id = ?")
      .get(String(proposalId))
    expect(JSON.parse(String(row?.["payload_json"]))).toMatchObject({
      args: { id: "t1" },
    })
  })

  it("answers a flagged to-do exactly as one that is not there, or is a project", async () => {
    const { context: ctx } = context({
      "/things/items/flagged": () => ({
        status: 200,
        body: todo("flagged", "Call the doctor about results"),
      }),
      "/things/items/p1": () => ({
        status: 200,
        body: project("p1", "Garden", "open"),
      }),
      "/things/items/gone": () => ({
        status: 404,
        body: { code: "not_found", message: "no such item" },
      }),
    })
    const answers = []
    for (const id of ["flagged", "p1", "gone"])
      answers.push(
        await run("propose_things_update", { id, title: "Renamed" }, ctx)
      )
    expect(answers[0]).toEqual({
      outcome: "refused",
      message:
        "eido found no to-do for you with that id; use an id from things_list",
    })
    expect(answers[1]).toEqual(answers[0])
    expect(answers[2]).toEqual(answers[0])
    expect(queued(ctx)).toBe(0)
  })

  it.each([
    ["longer than things_todo shows", "stamp ".repeat(700)],
    ["flagged", "ask the doctor"],
  ])(
    "will not replace notes that are %s, but changes other fields",
    async (_name, notes) => {
      const { context: ctx } = context({
        "/things/items/t1": () => ({
          status: 200,
          body: todo("t1", "Buy stamps", { notes }),
        }),
      })
      const refused = await run(
        "propose_things_update",
        { id: "t1", notes: "replacement" },
        ctx
      )
      expect(refused).toEqual({
        outcome: "refused",
        message:
          "things_todo does not show this to-do's notes in full, so they cannot be replaced; leave notes out",
      })
      expect(queued(ctx)).toBe(0)
      expect(
        payload(
          ctx,
          await run("propose_things_update", { id: "t1", tags: [] }, ctx)
        )
      ).toEqual({ kind: "things.update_todo", args: { id: "t1", tags: [] } })
    }
  )

  it("passes on a Things read failure rather than calling the to-do missing", async () => {
    const down: Route = () => ({
      status: 502,
      body: { code: "things_unavailable", message: "Things is unavailable" },
    })
    const { context: ctx } = context({
      ...THINGS_ROUTES,
      "/things/items/t2": down,
      "/things/projects": down,
    })
    for (const args of [
      { id: "t2", title: "x" },
      { id: "t1", project: "p1" },
    ])
      expect(await run("propose_things_update", args, ctx)).toEqual({
        outcome: "failed",
        message: "Things is unavailable",
      })
  })
})

describe("what a proposal tool says about approval", () => {
  /** What a client is told of each tool while changes ask, or run, everywhere. */
  const described = (act: 1 | 2) => {
    const s = setup(withApple())
    current = s
    openRules(s.db, act)
    return new Map(
      offeredTools(s.db, ["proposals"], {
        party: "claude",
        access: () => accessState(s.db),
      }).map((offer) => [offer.tool.name, advertisedDescription(offer)])
    )
  }
  const WAITS = "It waits for the owner to approve it in eido."

  const THINGS = [
    "propose_things_todo",
    "propose_things_schedule",
    "propose_things_complete",
    "propose_things_update",
    "propose_things_cancel",
    "propose_things_project",
  ]
  const APPLE = [
    "propose_reminder",
    "propose_reminder_complete",
    "propose_calendar_event",
    "propose_calendar_event_update",
  ]

  it("promises a wait for every change while each one asks", () => {
    const words = described(1)
    for (const name of [...THINGS, ...APPLE])
      expect(words.get(name), name).toContain(WAITS)
  })

  it("says a Things change may run at once where the rules let it, and an Apple one never", () => {
    const words = described(2)
    for (const name of THINGS) {
      expect(words.get(name), name).not.toContain(WAITS)
      expect(words.get(name), name).toContain("run these without asking")
    }
    for (const name of APPLE) {
      expect(words.get(name), name).toContain(WAITS)
      expect(words.get(name), name).not.toContain("without asking")
    }
  })

  it("says in the update tool that notes and tags replace", () => {
    expect(described(1).get("propose_things_update")).toMatch(
      /notes replace all of its notes and tags replace all of its tags/
    )
  })
})

// The arguments only a gate-made Things restore carries (ADR 0019 decision 4).
describe("the Things proposal tools and restore-only arguments", () => {
  it.each([
    ["propose_things_todo", { title: "x" }],
    ["propose_things_schedule", { id: "t1", when: "today" }],
    ["propose_things_complete", { id: "t1" }],
    ["propose_things_cancel", { id: "t1" }],
    ["propose_things_update", { id: "t1", when: "today" }],
    ["propose_things_project", { title: "x" }],
  ])("%s refuses each one and queues nothing", async (name, args) => {
    const { context: ctx } = autoThings()
    for (const extra of [
      { expected: "x" },
      { status: "open" },
      { placement: "inbox" },
      { container: "none" },
      { op: "things.restore" },
    ]) {
      await expect(run(name, { ...args, ...extra }, ctx)).rejects.toThrow(
        Object.keys(extra)[0]
      )
    }
    expect(queued(ctx)).toBe(0)
  })
})
