import type { ToolDef } from "../inference/types"

/** The kinds of model request context is assembled for. */
export type TaskType = "ask" | "propose"

/** Context budget per task type, in estimated tokens. The values come from configuration. */
export type ContextBudgets = Record<TaskType, number>

export const TOOL_AREAS = ["email", "calendar", "files", "things"] as const
export type ToolArea = (typeof TOOL_AREAS)[number]

const AREA_KEYWORDS: Record<ToolArea, RegExp> = {
  email:
    /\b(e-?mails?|mails?|messages?|inbox|repl(y|ies|ied)|forward(ed)?|archive[ds]?|drafts?|send|sent|labels?|unread|trash|threads?|attachments?)\b/i,
  calendar:
    /\b(calendars?|meetings?|events?|invites?|invitations?|appointments?|schedul(e|ed|ing)|reschedul(e|ed|ing)|reminders?|remind)\b/i,
  files: /\b(files?|folders?|documents?|docs?|renam(e|ed|ing)|pdfs?)\b/i,
  // `todo` skips file names such as notes/todo.txt, and `project` needs a creating verb, so a
  // "projects folder" or a "Project kickoff" meeting does not open the Things kinds.
  things:
    /\b(to-?dos?(?!\.\w)|tasks?|things|(add|create|make|start|new)\s+(an?\s+|the\s+)?(things\s+)?projects?)\b/i,
}

/** The first segment of a verb name (`email.archive`) decides its area. */
const NAME_AREAS: Record<string, ToolArea> = {
  email: "email",
  calendar: "calendar",
  // No `reminder`: `reminder.create` has no connector operation, so the gate refuses it with
  // `no_operation`. Reminders go to `apple.reminder_create` (#948).
  file: "files",
  things: "things",
}

/** A verb whose action is one of these only reads. */
const READ_ACTIONS = new Set([
  "search",
  "read",
  "get",
  "list",
  "find",
  "lookup",
])

// Trash restoration is a gate-derived operation: the gate supplies the message ids and prior
// labels from its authenticated trash receipt, so models never construct this intent directly.
const GATE_DERIVED_ACTIONS = new Set(["untrash"])

// These Things verbs act on an existing todo and require its `id`. The model only knows an id from
// the Todos block of the pack (see `listOpenTodos`), so each is offered only when the request names
// the action and a Things area word, and the caller drops the offer when no todo matched (#744).
const ID_DEPENDENT_THINGS_VERBS: Record<string, RegExp> = {
  "things.cancel_todo":
    /\b(cancel(l?ed|l?ing)?|drop|abandon(ed)?|scrap(ped)?)\b/i,
  "things.complete_todo":
    /\b(complet(e|es|ed|ing)|finish(es|ed|ing)?|done|(check|tick)(ed)?\s+off)\b/i,
  "things.schedule_todo":
    /\b(schedul(e|es|ed|ing)|reschedul(e|es|ed|ing)|postpon(e|es|ed|ing)|defer(red|ring)?|snooze)\b/i,
  "things.update_todo":
    /\b(updat(e|es|ed|ing)|renam(e|es|ed|ing)|edit(s|ed|ing)?|chang(e|es|ed|ing)|retitle)\b/i,
}

/** The Things kinds whose args carry the id of an existing todo. */
export const ID_DEPENDENT_THINGS_KINDS: ReadonlySet<string> = new Set(
  Object.keys(ID_DEPENDENT_THINGS_VERBS)
)

// `things.add_todo` and `things.add_project` create something new. When a request names an action on
// an existing todo and nothing in it asks for a creation, offering them lets the model add a todo
// beside the update (#759). "Add the tag ..." adds a field to a todo, so it is not a creation.
const CREATION =
  /\b(add|create|make|capture)\b|\b(start|new)\s+(an?\s+|the\s+)?(to-?dos?|tasks?|projects?)\b/i
const FIELD_ADD =
  /\badd\s+(?:an?\s+|the\s+|some\s+)?(?:tags?|notes?|deadline|due\s+dates?|labels?)\b/gi
const CREATING_THINGS_KINDS = new Set(["things.add_todo", "things.add_project"])

function actsOnExistingTodoOnly(text: string): boolean {
  const names = Object.values(ID_DEPENDENT_THINGS_VERBS).some((v) =>
    v.test(text)
  )
  return names && !CREATION.test(text.replace(FIELD_ADD, ""))
}

/**
 * The Apple write kinds offered on the proposal path. `apple.event_update` (#785) names an event by
 * the id and calendar id the Events block shows, so like the Things verbs above it is offered only
 * for a calendar request and the caller drops it unless the best matching event can take it. The
 * create kinds (#948) name a calendar or reminder list the Apple targets block shows, so the caller
 * drops them unless the Apple connector is configured and listed a writable one.
 * `apple.reminder_complete` (#956) names an existing reminder by the id the Reminders block shows,
 * so it is offered only for a request that names completing a reminder and the caller drops it
 * unless a listed reminder matched. The gate has no Apple event delete, so there is no cancel kind
 * to offer.
 */
export const APPLE_EVENT_UPDATE_KIND = "apple.event_update"
export const APPLE_EVENT_CREATE_KIND = "apple.event_create"
export const APPLE_REMINDER_CREATE_KIND = "apple.reminder_create"
export const APPLE_REMINDER_COMPLETE_KIND = "apple.reminder_complete"

/** A request for a reminder, which `apple.reminder_create` carries out. */
const REMINDER_WORDS = /\b(reminders?|remind(s|ed|ing)?)\b/i
const REMINDER_WORDS_ALL = new RegExp(REMINDER_WORDS.source, "gi")

/**
 * A request that names an existing reminder (the noun, not "remind me") and finishing it: "mark the
 * passport reminder as done". "Remind me to finish the report" names no existing reminder.
 */
const REMINDER_NOUN = /\breminders?\b/i
const REMINDER_DONE =
  /\b(complet(e|es|ed|ing)|finish(es|ed|ing)?|done|(check|tick)(ed)?\s+off)\b/i

/**
 * Whether a request marks an existing reminder done. The caller leaves `apple.reminder_create` out
 * beside `apple.reminder_complete` unless `namesReminderCreation`, so the model cannot add a
 * second reminder for what the owner only finished.
 */
export function namesReminderCompletion(text: string): boolean {
  return REMINDER_NOUN.test(text) && REMINDER_DONE.test(text)
}

const REMINDER_CREATION =
  /\b(add|create|make|new|set(\s+up)?)\b|\bremind(s)?\s+(me|us)\b/i

/** Whether a request asks for a new reminder: "add a reminder to ...", "remind me to ...". */
export function namesReminderCreation(text: string): boolean {
  return REMINDER_CREATION.test(text.replace(FIELD_ADD, ""))
}

// A request that starts something on the calendar. An update such as "move the dentist
// appointment" holds none of these, so it is not offered a create beside the update.
const EVENT_CREATION =
  /\b(add|create|make|book|schedule|new|set\s+up|block\s+off)\b/i

/**
 * Whether a calendar request asks for a new event. A request that only changes an event the owner
 * already has does not, so the caller can leave `apple.event_create` out beside `apple.event_update`
 * rather than let the model add a second event (#759). "Add the notes ..." adds a field, not an event.
 */
export function namesEventCreation(text: string): boolean {
  return EVENT_CREATION.test(text.replace(FIELD_ADD, ""))
}

const CLAUSE_END = /[,.;\n]|\b(?:and|then)\b/i

/**
 * Whether a request asks for something on the calendar in a part of its own, not only in what a
 * reminder or a to-do is about: "add lunch to my calendar and remind me to call Cleo" does, "remind
 * me to book the dentist" and "schedule the passport to-do" do not.
 */
export function asksForEvent(text: string): boolean {
  return text
    .split(CLAUSE_END)
    .some(
      (part) =>
        !REMINDER_WORDS.test(part) &&
        !AREA_KEYWORDS.things.test(part) &&
        (/\bcalendars?\b/i.test(part) ||
          (namesEventCreation(part) &&
            AREA_KEYWORDS.calendar.test(part) &&
            !AREA_KEYWORDS.email.test(part)))
    )
}

/** Money movement and permanent deletes are never offered, whatever the catalog holds. */
const FORBIDDEN_SEGMENT =
  /^(pay|payment|payments|transfer|wire|refund|purchase|buy|charge|withdraw|deposit|expunge|purge|destroy|wipe|erase|shred)$|permanent/i

function segments(tool: ToolDef): string[] {
  return tool.function.name.split(/[._-]/).filter((s) => s !== "")
}

function isForbidden(tool: ToolDef): boolean {
  return segments(tool).some((s) => FORBIDDEN_SEGMENT.test(s))
}

/** An id-dependent Things kind is offered only when the request names its action. */
function idKindNamed(tool: ToolDef, text: string): boolean {
  const verbs = ID_DEPENDENT_THINGS_VERBS[tool.function.name.toLowerCase()]
  return verbs !== undefined && verbs.test(text)
}

function isRead(tool: ToolDef): boolean {
  const action = segments(tool).at(-1)
  return action !== undefined && READ_ACTIONS.has(action.toLowerCase())
}

function areaOf(tool: ToolDef): ToolArea | undefined {
  const first = segments(tool)[0]
  return first === undefined ? undefined : NAME_AREAS[first.toLowerCase()]
}

/** The areas a request mentions, by keyword. Deterministic; no model call. */
export function detectAreas(text: string): ToolArea[] {
  return TOOL_AREAS.filter((area) => AREA_KEYWORDS[area].test(text))
}

/**
 * The tools offered for one request: every read verb, plus, for `propose`, the write verbs of the
 * areas the request mentions. `ask` only answers, so it never gets a write verb. An unrecognized
 * request gets read verbs only. Output is sorted by name, so the prompt prefix is stable.
 */
export function selectTools(
  request: { text: string; task: TaskType },
  catalog: ToolDef[]
): ToolDef[] {
  const areas = new Set(detectAreas(request.text))
  return catalog
    .filter((tool) => {
      if (isForbidden(tool)) return false
      if (GATE_DERIVED_ACTIONS.has(segments(tool).at(-1)?.toLowerCase() ?? ""))
        return false
      if (ID_DEPENDENT_THINGS_KINDS.has(tool.function.name.toLowerCase()))
        return (
          request.task === "propose" &&
          areas.has("things") &&
          idKindNamed(tool, request.text)
        )
      const name = tool.function.name.toLowerCase()
      // "Remind me to call Cleo" is a reminder, not an event: it makes `calendar` an area, but an
      // event kind is offered only when a calendar word is left once the reminder words are removed.
      if (name === APPLE_EVENT_UPDATE_KIND || name === APPLE_EVENT_CREATE_KIND)
        return (
          request.task === "propose" &&
          AREA_KEYWORDS.calendar.test(
            request.text.replace(REMINDER_WORDS_ALL, " ")
          )
        )
      if (name === APPLE_REMINDER_CREATE_KIND)
        return request.task === "propose" && REMINDER_WORDS.test(request.text)
      if (name === APPLE_REMINDER_COMPLETE_KIND)
        return (
          request.task === "propose" && namesReminderCompletion(request.text)
        )
      if (isRead(tool)) return true
      if (request.task !== "propose") return false
      if (
        CREATING_THINGS_KINDS.has(tool.function.name.toLowerCase()) &&
        actsOnExistingTodoOnly(request.text)
      )
        return false
      const area = areaOf(tool)
      return area !== undefined && areas.has(area)
    })
    .sort((a, b) =>
      a.function.name < b.function.name
        ? -1
        : a.function.name > b.function.name
          ? 1
          : 0
    )
}
