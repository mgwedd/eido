import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAppleCalendarList,
  validateGateAppleEventList,
  validateGateAppleReminderList,
  validateGateThingsTodoList,
} from "@eido/schemas"
import type { AssistantSurface, GateThingsTodoItem } from "@eido/schemas"
import { getConnectorHealth } from "../connector-health"
import type { Handler, Reply } from "../http"
import { pendingIntents, propose } from "../intents"
import type { Policy } from "../policy"
import { isDeterministicSensitive } from "../sensitivity"
import {
  ArgumentError,
  isRecord,
  onlyKeys,
  oneOf,
  optionalInteger,
  optionalText,
  optionalTextList,
  requiredText,
} from "./args"
import type { Args } from "./args"

// The remote assistant connector's tools (#1186, ADR 0018), each in the narrowest shape its
// surface allows. Reads go through the gate's own data-plane handler, in process, so every
// existing check, connector-health count and audit row applies; this module then drops what
// the surface does not offer. Proposals go through `propose` marked remote, so they wait for the
// owner's signed approval and nothing here ever executes one.

export type AssistantContext = {
  db: DatabaseSync
  policy: Policy
  /** The gate's data-plane handler; reads are synthetic GETs against it. */
  dataPlane: Handler
  notifyPending?: () => void
  now: () => number
}

export type ToolResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "refused" | "failed"; message: string }

export type AssistantTool = {
  name: string
  surface: AssistantSurface
  title: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly: boolean
  run: (args: Args, context: AssistantContext) => Promise<ToolResult>
}

/** The fixed note stored with every remote proposal, shown on its approval card. */
export const REMOTE_RATIONALE =
  "Proposed by Claude through the eido connector. Approve only if you asked for it."

const DAY_MS = 86_400_000
const MAX_CALENDARS = 50
const MAX_LISTED = 200
const THINGS_LISTS = [
  "Today",
  "Inbox",
  "Upcoming",
  "Anytime",
  "Someday",
] as const
const THINGS_WHEN = /^(today|tomorrow|someday|[0-9]{4}-[0-9]{2}-[0-9]{2})$/
const DATE_TIME =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,3})?)?(Z|[+-][0-9]{2}:[0-9]{2})$/

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false }

async function read(
  context: AssistantContext,
  path: string,
  query: Readonly<Record<string, string>> = {}
): Promise<{ ok: true; body: unknown } | { ok: false; message: string }> {
  const reply: Reply = await context.dataPlane({
    method: "GET",
    path,
    query: new URLSearchParams(query),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: "" }),
  })
  if (reply.status === 200) return { ok: true, body: reply.body }
  const message =
    isRecord(reply.body) && typeof reply.body["message"] === "string"
      ? reply.body["message"]
      : `the gate answered ${String(reply.status)}`
  return { ok: false, message }
}

function failed(message: string): ToolResult {
  return { outcome: "failed", message }
}

/** A value the owner's sensitivity rules flag never leaves the Mac through this connector. */
function sensitive(
  context: AssistantContext,
  values: readonly string[]
): boolean {
  return values.some((value) =>
    isDeterministicSensitive(value, context.policy.sensitivity)
  )
}

function todoView(context: AssistantContext, item: GateThingsTodoItem) {
  const shown = [item.name, item.project ?? "", item.area ?? "", ...item.tags]
  if (sensitive(context, shown)) return { id: item.id, withheld: true }
  return {
    id: item.id,
    title: item.name,
    status: item.status,
    project: item.project,
    area: item.area,
    tags: item.tags,
    deadline: item.dueDate,
  }
}

async function thingsItems(
  context: AssistantContext,
  path: string,
  query: Readonly<Record<string, string>> = {}
): Promise<ToolResult> {
  const answer = await read(context, path, query)
  if (!answer.ok) return failed(answer.message)
  const list = validateGateThingsTodoList(answer.body)
  if (!list.ok) return failed("Things returned an unexpected list")
  const items = list.value.items.slice(0, MAX_LISTED)
  return {
    outcome: "ok",
    value: {
      items: items.map((item) => todoView(context, item)),
      ...(list.value.items.length > items.length
        ? { truncated: list.value.items.length - items.length }
        : {}),
    },
  }
}

type Interval = { start: number; end: number }

function merge(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start)
  const merged: Interval[] = []
  for (const interval of sorted) {
    const last = merged.at(-1)
    if (last !== undefined && interval.start <= last.end)
      last.end = Math.max(last.end, interval.end)
    else merged.push({ ...interval })
  }
  return merged
}

async function calendarBusy(
  args: Args,
  context: AssistantContext
): Promise<ToolResult> {
  onlyKeys(args, ["days"])
  const days = optionalInteger(args, "days", 1, 14) ?? 7
  const from = context.now()
  const to = from + days * DAY_MS
  const calendars = await read(context, "/apple/calendars")
  if (!calendars.ok) return failed(calendars.message)
  const list = validateGateAppleCalendarList(calendars.body)
  if (!list.ok) return failed("Calendar returned an unexpected list")
  const busy: Interval[] = []
  for (const calendar of list.value.calendars.slice(0, MAX_CALENDARS)) {
    const events = await read(context, "/apple/events", {
      calendarId: calendar.id,
      start: new Date(from).toISOString(),
      end: new Date(to).toISOString(),
    })
    if (!events.ok) return failed(events.message)
    const parsed = validateGateAppleEventList(events.body)
    if (!parsed.ok) return failed("Calendar returned an unexpected list")
    for (const event of parsed.value.events) {
      if (event.allDay) continue
      const start = Math.max(Date.parse(event.start), from)
      const end = Math.min(Date.parse(event.end), to)
      if (Number.isFinite(start) && Number.isFinite(end) && end > start)
        busy.push({ start, end })
    }
  }
  return {
    outcome: "ok",
    value: {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      busy: merge(busy).map((interval) => ({
        start: new Date(interval.start).toISOString(),
        end: new Date(interval.end).toISOString(),
      })),
    },
  }
}

async function remindersList(
  args: Args,
  context: AssistantContext
): Promise<ToolResult> {
  onlyKeys(args, [])
  const lists = await read(context, "/apple/reminder-lists")
  if (!lists.ok) return failed(lists.message)
  const parsed = reminderLists(lists.body)
  if (parsed === undefined)
    return failed("Reminders returned an unexpected list")
  const reminders: Record<string, unknown>[] = []
  for (const list of parsed.slice(0, MAX_CALENDARS)) {
    const answer = await read(context, "/apple/reminders", {
      listId: list.id,
      completedSince: new Date(context.now()).toISOString(),
    })
    if (!answer.ok) return failed(answer.message)
    const items = validateGateAppleReminderList(answer.body)
    if (!items.ok) return failed("Reminders returned an unexpected list")
    for (const reminder of items.value.reminders) {
      if (reminder.completed) continue
      reminders.push(
        sensitive(context, [reminder.title, list.title])
          ? { id: reminder.id, withheld: true }
          : {
              id: reminder.id,
              title: reminder.title,
              due: reminder.due,
              list: list.title,
              listId: list.id,
            }
      )
    }
  }
  const shown = reminders.slice(0, MAX_LISTED)
  return {
    outcome: "ok",
    value: {
      reminders: shown,
      ...(reminders.length > shown.length
        ? { truncated: reminders.length - shown.length }
        : {}),
    },
  }
}

/** Reminder lists come back in the calendar list's shape. */
function reminderLists(
  body: unknown
): readonly { id: string; title: string }[] | undefined {
  const parsed = validateGateAppleCalendarList(body)
  return parsed.ok ? parsed.value.calendars : undefined
}

function proposal(
  kind: string,
  intentArgs: Record<string, unknown>,
  context: AssistantContext
): ToolResult {
  const result = propose(context.db, context.policy, {
    intent: { kind, args: intentArgs },
    origin: "reactive",
    remote: true,
    rationale: REMOTE_RATIONALE,
  })
  if (!result.ok)
    return {
      outcome: "refused",
      message: `eido refused this proposal: ${result.errors[0] ?? result.code}`,
    }
  context.notifyPending?.()
  return {
    outcome: "ok",
    value: {
      proposalId: result.intentId,
      state: result.state,
      next: "It waits for the owner to approve it with their passkey in eido. Nothing has changed yet.",
    },
  }
}

const TITLE = { min: 1, max: 200 }
const ID = { min: 1, max: 128 }
const WHEN = {
  min: 1,
  max: 10,
  pattern: THINGS_WHEN,
  hint: "today, tomorrow, someday or YYYY-MM-DD",
}

export const ASSISTANT_TOOLS: readonly AssistantTool[] = [
  {
    name: "approvals_waiting",
    surface: "status",
    title: "Approvals waiting",
    description:
      "How many actions wait for the owner's approval in eido, by kind, and when the oldest arrived. No content.",
    inputSchema: NO_ARGS,
    readOnly: true,
    run: (args, context) => {
      onlyKeys(args, [])
      const pending = pendingIntents(context.db)
      const byKind: Record<string, number> = {}
      for (const intent of pending)
        byKind[intent.kind] = (byKind[intent.kind] ?? 0) + 1
      return Promise.resolve({
        outcome: "ok",
        value: {
          waiting: pending.length,
          byKind,
          oldestAt: pending[0]?.createdAt ?? null,
        },
      })
    },
  },
  {
    name: "connector_health",
    surface: "status",
    title: "Connector health",
    description:
      "Whether each of eido's connectors (mail, calendar, Things and so on) is healthy, degraded or failing. No content.",
    inputSchema: NO_ARGS,
    readOnly: true,
    run: (args, context) => {
      onlyKeys(args, [])
      return Promise.resolve({
        outcome: "ok",
        value: {
          connectors: getConnectorHealth(context.db, context.now()).map(
            (connector) => ({
              name: connector.name,
              health: connector.health,
            })
          ),
        },
      })
    },
  },
  {
    name: "things_list",
    surface: "things",
    title: "List Things to-dos",
    description:
      "To-dos in one Things list: id, title, status, project, area, tags and deadline. Notes and checklists are never included, and to-dos the owner's sensitivity rules flag are withheld.",
    inputSchema: {
      type: "object",
      properties: {
        list: { type: "string", enum: [...THINGS_LISTS], default: "Today" },
      },
      additionalProperties: false,
    },
    readOnly: true,
    run: (args, context) => {
      onlyKeys(args, ["list"])
      const list = oneOf(args, "list", THINGS_LISTS, "Today")
      return thingsItems(context, `/things/lists/${list}`)
    },
  },
  {
    name: "things_due",
    surface: "things",
    title: "Things deadlines",
    description:
      "To-dos with a deadline in the next few days, in the same narrow shape as things_list.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    run: (args, context) => {
      onlyKeys(args, ["days"])
      const days = optionalInteger(args, "days", 1, 30) ?? 7
      return thingsItems(context, "/things/lists/deadline", {
        daysAhead: String(days),
      })
    },
  },
  {
    name: "calendar_busy",
    surface: "calendar_busy",
    title: "Busy times",
    description:
      "When the owner is busy over the next days, as merged start and end times only: no titles, places, notes or people. All-day events are left out.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 14, default: 7 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    run: calendarBusy,
  },
  {
    name: "reminders_list",
    surface: "reminders",
    title: "Open reminders",
    description:
      "Open Apple Reminders: id, title, due time and list. Notes are never included, and reminders the owner's sensitivity rules flag are withheld.",
    inputSchema: NO_ARGS,
    readOnly: true,
    run: remindersList,
  },
  {
    name: "propose_things_todo",
    surface: "proposals",
    title: "Propose a Things to-do",
    description:
      "Propose adding a to-do to Things. It is not added until the owner approves it with their passkey in eido.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        notes: { type: "string", maxLength: 2000 },
        when: {
          type: "string",
          description: "today, tomorrow, someday or YYYY-MM-DD",
        },
        deadline: { type: "string", description: "YYYY-MM-DD" },
        tags: {
          type: "array",
          maxItems: 10,
          items: { type: "string", minLength: 1, maxLength: 100 },
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, context) => {
      onlyKeys(args, ["title", "notes", "when", "deadline", "tags"])
      const notes = optionalText(args, "notes", { max: 2000 })
      const when = optionalText(args, "when", WHEN)
      const deadline = optionalText(args, "deadline", {
        min: 10,
        max: 10,
        pattern: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
        hint: "YYYY-MM-DD",
      })
      const tags = optionalTextList(args, "tags", 10, 100)
      return Promise.resolve(
        proposal(
          "things.add_todo",
          {
            title: requiredText(args, "title", TITLE),
            ...(notes === undefined ? {} : { notes }),
            ...(when === undefined ? {} : { when }),
            ...(deadline === undefined ? {} : { deadline }),
            ...(tags === undefined ? {} : { tags }),
          },
          context
        )
      )
    },
  },
  {
    name: "propose_things_schedule",
    surface: "proposals",
    title: "Propose rescheduling a Things to-do",
    description:
      "Propose moving a Things to-do (by the id from things_list) to another day. It waits for the owner's approval in eido.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128 },
        when: {
          type: "string",
          description: "today, tomorrow, someday or YYYY-MM-DD",
        },
      },
      required: ["id", "when"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, context) => {
      onlyKeys(args, ["id", "when"])
      return Promise.resolve(
        proposal(
          "things.schedule_todo",
          {
            id: requiredText(args, "id", ID),
            when: requiredText(args, "when", WHEN),
          },
          context
        )
      )
    },
  },
  {
    name: "propose_things_complete",
    surface: "proposals",
    title: "Propose completing a Things to-do",
    description:
      "Propose marking a Things to-do (by the id from things_list) done. It waits for the owner's approval in eido.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1, maxLength: 128 } },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, context) => {
      onlyKeys(args, ["id"])
      return Promise.resolve(
        proposal(
          "things.complete_todo",
          { id: requiredText(args, "id", ID) },
          context
        )
      )
    },
  },
  {
    name: "propose_reminder",
    surface: "proposals",
    title: "Propose a reminder",
    description:
      "Propose an Apple reminder in a list (listId from reminders_list). It waits for the owner's approval in eido.",
    inputSchema: {
      type: "object",
      properties: {
        listId: { type: "string", minLength: 1, maxLength: 1024 },
        title: { type: "string", minLength: 1, maxLength: 200 },
        notes: { type: "string", maxLength: 2000 },
        due: {
          type: "string",
          description: "An ISO 8601 date and time with its offset",
        },
      },
      required: ["listId", "title"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, context) => {
      onlyKeys(args, ["listId", "title", "notes", "due"])
      const notes = optionalText(args, "notes", { max: 2000 })
      const due = optionalText(args, "due", {
        min: 20,
        max: 40,
        pattern: DATE_TIME,
        hint: "an ISO 8601 date and time with its offset",
      })
      if (due !== undefined && !Number.isFinite(Date.parse(due)))
        throw new ArgumentError("due is not a real date and time")
      return Promise.resolve(
        proposal(
          "apple.reminder_create",
          {
            listId: requiredText(args, "listId", { min: 1, max: 1024 }),
            title: requiredText(args, "title", TITLE),
            ...(notes === undefined ? {} : { notes }),
            ...(due === undefined ? {} : { due }),
          },
          context
        )
      )
    },
  },
  {
    name: "propose_reminder_complete",
    surface: "proposals",
    title: "Propose completing a reminder",
    description:
      "Propose marking an Apple reminder (by the id from reminders_list) done. It waits for the owner's approval in eido.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1, maxLength: 1024 } },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, context) => {
      onlyKeys(args, ["id"])
      return Promise.resolve(
        proposal(
          "apple.reminder_complete",
          { id: requiredText(args, "id", { min: 1, max: 1024 }) },
          context
        )
      )
    },
  },
]

/** The tools the configured surfaces offer, in a fixed order. */
export function enabledTools(
  surfaces: readonly AssistantSurface[]
): readonly AssistantTool[] {
  return ASSISTANT_TOOLS.filter((tool) => surfaces.includes(tool.surface))
}
