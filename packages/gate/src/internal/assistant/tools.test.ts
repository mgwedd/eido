import { afterEach, describe, expect, it } from "vitest"
import type { AssistantSurface } from "@eido/schemas"
import type { GateRequest, Reply } from "../http"
import { intentStatus } from "../intents"
import { auditRows, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ArgumentError } from "./args"
import { ASSISTANT_TOOLS, enabledTools, REMOTE_RATIONALE } from "./tools"
import type { AssistantContext, ToolResult } from "./tools"

const NOW = Date.parse("2026-12-12T10:00:00.000Z")
const HOUR = 3_600_000

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

type Route = (request: GateRequest) => Reply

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

function context(routes: Record<string, Route> = {}): {
  context: AssistantContext
  requests: GateRequest[]
  notified: () => number
} {
  current = setup()
  const requests: GateRequest[] = []
  let notified = 0
  const s = current
  return {
    requests,
    notified: () => notified,
    context: {
      db: s.db,
      policy: s.policy,
      now: () => NOW,
      notifyPending: () => {
        notified += 1
      },
      dataPlane: (request) => {
        requests.push(request)
        const route = routes[request.path]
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

describe("enabledTools", () => {
  it("offers only the content-free status tools by default", () => {
    expect(enabledTools(["status"]).map((tool) => tool.name)).toEqual([
      "approvals_waiting",
      "connector_health",
    ])
  })

  it("offers each surface's tools only when it is named", () => {
    const names = (surfaces: AssistantSurface[]) =>
      enabledTools(surfaces).map((tool) => tool.name)
    expect(names(["things"])).toEqual([
      "things_list",
      "things_due",
      "things_todo",
      "things_projects",
      "things_areas_tags",
    ])
    expect(names(["calendar"])).toEqual(["calendar_events"])
    expect(names(["calendar_busy"])).toEqual(["calendar_busy"])
    expect(names(["reminders"])).toEqual(["reminders_list"])
    expect(names(["replies"])).toEqual(["reply_tracking"])
    expect(names(["answers"])).toEqual(["ask_local"])
    expect(names(["proposals"])).toEqual([
      "propose_things_todo",
      "propose_things_schedule",
      "propose_things_complete",
      "propose_reminder",
      "propose_reminder_complete",
    ])
  })

  it("marks every tool low sensitivity except reply tracking and local answers, which stay off until signed on", () => {
    expect(
      ASSISTANT_TOOLS.filter((tool) => tool.sensitivity !== "low").map(
        (tool) => [tool.name, tool.sensitivity]
      )
    ).toEqual([
      ["reply_tracking", "sensitive"],
      ["ask_local", "sensitive"],
    ])
  })

  it("never offers a tool for money, deletes, mail or files", () => {
    for (const tool of ASSISTANT_TOOLS)
      expect(tool.name).not.toMatch(/mail|file|delete|pay|money|send/)
  })
})

describe("status tools", () => {
  it("counts waiting approvals by kind without their content", async () => {
    const { context: ctx } = context()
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
      ])
    )
    expect(connectors).toHaveLength(5)
  })

  it("says stopped and access_refused for a connector the gate turned off after macOS refused it", async () => {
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
          reason: "access_refused",
        },
      ])
    )
    expect(JSON.stringify(result)).not.toContain('"open"')
  })

  it("gives a degraded connector a reason and never passes an unknown error through", async () => {
    const { context: ctx } = context()
    ctx.db
      .prepare(
        "UPDATE connectors SET health = 'degraded', last_error = 'something private happened' WHERE name = 'mail'"
      )
      .run()
    const result = value(await run("connector_health", {}, ctx))
    expect(result["connectors"]).toEqual(
      expect.arrayContaining([
        { name: "mail", enabled: true, health: "degraded", reason: "error" },
      ])
    )
    expect(JSON.stringify(result)).not.toContain("private")
  })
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
    expect(requests[0]?.query.get("daysAhead")).toBe("3")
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
    expect(requests.map((r) => r.path)).toEqual(["/things/items/t%201"])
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
        { id: "p1", title: "Kitchen", area: null, deadline: null, todos: 2 },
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
  it("lands a remote to-do in pending approval even where local policy would run it at once", async () => {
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
      rationale: REMOTE_RATIONALE,
    })
    expect(notified()).toBe(1)
    expect(auditRows(ctx.db).map((r) => r.action)).toContain(
      "intent.tier_escalated"
    )
  })

  it("keeps an auto tier and runs it at once when the owner set policy approval", async () => {
    const { context: ctx, notified } = context()
    const ran: string[] = []
    const result = value(
      await run(
        "propose_things_todo",
        { title: "Book flights" },
        {
          ...ctx,
          approval: "policy",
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
    expect(actions).toContain("intent.remote_policy_tier")
    expect(actions).not.toContain("intent.tier_escalated")
  })

  it("still waits for the passkey under policy approval when the kind's tier is approval", async () => {
    const { context: ctx } = context()
    const ran: string[] = []
    const result = value(
      await run(
        "propose_things_complete",
        { id: "t1" },
        {
          ...ctx,
          approval: "policy",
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
    const { context: ctx } = context()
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
    expect(requests[0]?.query.get("daysAhead")).toBe("7")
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
    const { context: ctx } = context()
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
