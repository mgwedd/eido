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
    expect(names(["things"])).toEqual(["things_list", "things_due"])
    expect(names(["calendar_busy"])).toEqual(["calendar_busy"])
    expect(names(["reminders"])).toEqual(["reminders_list"])
    expect(names(["proposals"])).toEqual([
      "propose_things_todo",
      "propose_things_schedule",
      "propose_things_complete",
      "propose_reminder",
      "propose_reminder_complete",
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
