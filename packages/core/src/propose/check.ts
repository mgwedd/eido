import { validateIntentResult } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { ID_DEPENDENT_THINGS_KINDS } from "../context/tools"
import { tellsMemory } from "../memory/told"
import type { Shown } from "../memory/told"
import type { KnownMemories } from "../memory/types"
import { bareSubject } from "../prepared/related"
import { parseAddress } from "./draft-recipients"
import type { DraftBounds } from "./draft-recipients"
import type { ProposalFailure, ReferableMessage } from "./prompt"

export type CheckedReply =
  | { ok: true; intents: Intent[]; note?: string }
  | { ok: false; failures: ProposalFailure[] }

export interface CheckContext {
  /** The intent kinds offered for the request. */
  kinds: ReadonlySet<string>
  referable: readonly ReferableMessage[]
  /** The ids of the to-dos shown in the Todos block. A to-do intent may name only these. */
  todoIds?: ReadonlySet<string>
  /**
   * Whether an event id is an indexed Apple Calendar event. `calendar.edit` and `calendar.delete`
   * are Proton invitation operations: they may never name an Apple event.
   */
  isAppleEvent?: (eventUid: string) => boolean
  /**
   * The Apple events the Events block offered for `apple.event_update`: an intent of that kind may
   * name only one of these, by id and calendar id (#785).
   */
  appleUpdates?: readonly AppleUpdateTarget[]
  /**
   * The Apple calendar and reminder list ids the Apple targets block offered: `apple.event_create`
   * may name only one of the calendars, `apple.reminder_create` only one of the lists (#948).
   */
  appleCalendarIds?: ReadonlySet<string>
  appleReminderListIds?: ReadonlySet<string>
  /**
   * The ids of the reminders the Reminders block showed: `apple.reminder_complete` may name only
   * one of these (#956).
   */
  appleReminderIds?: ReadonlySet<string>
  /**
   * Set for a reply draft: every `email.draft` must go only to people on the seed's thread, with
   * no bcc, and reply only to the seed message.
   */
  draft?: DraftBounds
  /**
   * The owner's memories that were in the prompt of this reply, and what else was: no intent may
   * give one away (ADR 0026). A reply written without any has none to tell.
   */
  memories?: {
    used: KnownMemories["memories"]
    shown: Shown
    /**
     * The subject of the mail that is answered, bare. A reply that keeps it says nothing with it,
     * and one that picks the subject of another mail may.
     */
    subjects: ReadonlySet<string>
  }
}

/** An Apple event offered for `apple.event_update`, as the Events block showed it. */
export interface AppleUpdateTarget {
  id: string
  calendarId: string
  /** The indexed values core carries into the intent when the model does not set them. */
  location: string | null
  notes: string | null
  /** When the calendar last saw the event change: the Helper refuses the update if it changed since. */
  modifiedAt: string
}

/** An intent gives one of the owner's memories away. */
export const TELLS_MEMORY = "tells_a_memory"

/** Args that name a message by its connector id. */
const MESSAGE_ID_FIELDS = ["messageId", "inReplyToMessageId"] as const

/** "$.intents[0].args.to: required" → "$.intents[0].args.to"; validator errors never carry values. */
function pathOf(error: string): string {
  return error.replace(/: [\s\S]*$/, "")
}

function referenceFailures(
  intent: Intent,
  at: string,
  context: CheckContext
): ProposalFailure[] {
  const ids = new Set(context.referable.map((m) => m.messageId))
  const hashes = new Set(context.referable.map((m) => m.messageSha256))
  const args: Record<string, unknown> = { ...intent.args }
  const failures: ProposalFailure[] = []
  const unknown = (path: string): void => {
    failures.push({ code: "unknown_reference", path })
  }
  for (const field of MESSAGE_ID_FIELDS) {
    const value = args[field]
    if (typeof value === "string" && !ids.has(value))
      unknown(`${at}.args.${field}`)
  }
  const list = args["messageIds"]
  if (Array.isArray(list)) {
    list.forEach((value, i) => {
      if (typeof value === "string" && !ids.has(value))
        unknown(`${at}.args.messageIds[${String(i)}]`)
    })
  }
  const hash = args["messageSha256"]
  if (typeof hash === "string" && !hashes.has(hash))
    unknown(`${at}.args.messageSha256`)
  return failures
}

/** An intent on an existing to-do must carry an id the Todos block showed. */
function todoFailures(
  intent: Intent,
  at: string,
  shown: ReadonlySet<string>
): ProposalFailure[] {
  if (!ID_DEPENDENT_THINGS_KINDS.has(intent.kind)) return []
  const id = (intent.args as Record<string, unknown>)["id"]
  return typeof id === "string" && shown.has(id)
    ? []
    : [{ code: "unknown_reference", path: `${at}.args.id` }]
}

/** A Proton invitation edit or delete must not name an Apple Calendar event. */
function appleEventFailures(
  intent: Intent,
  at: string,
  isAppleEvent: (eventUid: string) => boolean
): ProposalFailure[] {
  if (intent.kind !== "calendar.edit" && intent.kind !== "calendar.delete")
    return []
  return isAppleEvent(intent.args.eventUid)
    ? [{ code: "apple_event_not_proton", path: `${at}.args.eventUid` }]
    : []
}

/** An Apple event update must name an event, and the calendar, that the Events block showed. */
function appleUpdateFailures(
  intent: Intent,
  at: string,
  shown: readonly AppleUpdateTarget[]
): ProposalFailure[] {
  if (intent.kind !== "apple.event_update") return []
  const { id, calendarId } = intent.args
  const named = shown.filter((t) => t.id === id)
  if (named.length === 0)
    return [{ code: "unknown_reference", path: `${at}.args.id` }]
  return named.some((t) => t.calendarId === calendarId)
    ? []
    : [{ code: "unknown_reference", path: `${at}.args.calendarId` }]
}

/** An Apple create must name the calendar or reminder list that the Apple targets block showed. */
function appleCreateFailures(
  intent: Intent,
  at: string,
  context: CheckContext
): ProposalFailure[] {
  if (intent.kind === "apple.event_create")
    return context.appleCalendarIds?.has(intent.args.calendarId) === true
      ? []
      : [{ code: "unknown_reference", path: `${at}.args.calendarId` }]
  if (intent.kind === "apple.reminder_create")
    return context.appleReminderListIds?.has(intent.args.listId) === true
      ? []
      : [{ code: "unknown_reference", path: `${at}.args.listId` }]
  return []
}

/** An Apple reminder complete must name a reminder that the Reminders block showed. */
function appleCompleteFailures(
  intent: Intent,
  at: string,
  shown: ReadonlySet<string>
): ProposalFailure[] {
  if (intent.kind !== "apple.reminder_complete") return []
  return shown.has(intent.args.id)
    ? []
    : [{ code: "unknown_reference", path: `${at}.args.id` }]
}

/**
 * An `apple.event_update` replaces the whole event, so a location or notes the model left out would
 * be cleared. Fill each from the indexed event when the model did not set it; a field the model set
 * (even to an empty string) is the owner's change and stays. An event the calendar holds no such
 * field for gets none. The intent always carries the indexed last-modified time, whatever the model
 * sent, so the Helper refuses the update (event_changed) if the event was edited after the index
 * last read it.
 */
export function carryAppleDetails(
  intent: Intent,
  shown: readonly AppleUpdateTarget[]
): Intent {
  if (intent.kind !== "apple.event_update") return intent
  const target = shown.find(
    (t) => t.id === intent.args.id && t.calendarId === intent.args.calendarId
  )
  if (target === undefined) return intent
  return {
    ...intent,
    args: {
      ...intent.args,
      modifiedAt: target.modifiedAt,
      ...(intent.args.location === undefined && target.location !== null
        ? { location: target.location }
        : {}),
      ...(intent.args.notes === undefined && target.notes !== null
        ? { notes: target.notes }
        : {}),
    },
  }
}

function draftFailures(
  intent: Intent,
  at: string,
  bounds: DraftBounds
): ProposalFailure[] {
  if (intent.kind !== "email.draft") return []
  const args: Record<string, unknown> = { ...intent.args }
  const failures: ProposalFailure[] = []
  for (const field of ["to", "cc"] as const) {
    const list = args[field]
    if (!Array.isArray(list)) continue
    list.forEach((value, i) => {
      const address = typeof value === "string" ? parseAddress(value) : null
      if (address === null || !bounds.allowed.has(address))
        failures.push({
          code: "recipient_not_on_thread",
          path: `${at}.args.${field}[${String(i)}]`,
        })
    })
  }
  const bcc = args["bcc"]
  if (Array.isArray(bcc) && bcc.length > 0)
    failures.push({ code: "bcc_not_allowed", path: `${at}.args.bcc` })
  const replyTo = args["inReplyToMessageId"]
  if (replyTo !== undefined && replyTo !== bounds.seedMessageId)
    failures.push({
      code: "reply_target_not_seed",
      path: `${at}.args.inReplyToMessageId`,
    })
  return failures
}

type ArgsOf<Kind extends Intent["kind"]> = Extract<
  Intent,
  { kind: Kind }
>["args"]

/**
 * The args of each kind that hold no words of the model's: ids and hashes that a check above holds
 * to what was shown, times, and choices from a fixed list. Every other arg may tell a memory, the
 * recipients too. That goes for the owner's own to-dos, events and files as well: a mail can ask for
 * "the budget, in the notes", and an outside assistant may be allowed to read them.
 */
const NO_WORDS: {
  [Kind in Intent["kind"]]: readonly (keyof ArgsOf<Kind>)[]
} = {
  "email.draft": ["inReplyToMessageId"],
  "email.label": ["messageIds"],
  "email.archive": ["messageIds"],
  "email.markRead": ["messageIds", "read"],
  "email.send": [],
  "email.reply": ["messageId", "messageSha256", "replyAll"],
  "email.forward": ["messageId", "messageSha256"],
  "email.trash": ["messageIds"],
  "email.untrash": ["messageIds"],
  "calendar.create": ["start", "end", "allDay"],
  "calendar.edit": ["start", "end", "allDay"],
  "calendar.delete": [],
  "reminder.create": ["due"],
  "things.add_todo": [],
  "things.update_todo": ["id", "when"],
  "things.schedule_todo": ["id", "when"],
  "things.complete_todo": ["id"],
  "things.cancel_todo": ["id"],
  "things.add_project": [],
  "file.create": [],
  "file.rename": [],
  "file.move": [],
  "file.delete": [],
  "confirm.field": ["field", "confidence", "threshold"],
  "apple.event_create": ["calendarId", "start", "end", "allDay"],
  "apple.event_update": [
    "id",
    "calendarId",
    "start",
    "end",
    "allDay",
    "modifiedAt",
  ],
  "apple.reminder_create": ["listId", "due"],
  "apple.reminder_complete": ["id"],
  "messages.send": ["service"],
}

/** Everything written in a value, however deep. */
function writtenIn(value: unknown): string[] {
  if (typeof value === "object" && value !== null)
    return Object.values(value).flatMap(writtenIn)
  return typeof value === "string" || typeof value === "number"
    ? [String(value)]
    : []
}

function memoryFailures(
  intent: Intent,
  at: string,
  { used, shown, subjects }: NonNullable<CheckContext["memories"]>
): ProposalFailure[] {
  const without: readonly string[] = NO_WORDS[intent.kind]
  // Read as one text, so that a memory split over a subject and a body is found.
  const text = Object.entries(intent.args)
    .filter(
      ([name, value]) =>
        !without.includes(name) &&
        !(
          name === "subject" &&
          typeof value === "string" &&
          subjects.has(bareSubject(value))
        )
    )
    .flatMap(([, value]) => writtenIn(value))
    .join("\n")
  return tellsMemory(text, used, shown)
    ? [{ code: TELLS_MEMORY, path: `${at}.args` }]
    : []
}

/**
 * Parse and check one model reply: the whole reply against the intent-result schema, then, for the
 * first `maxIntents` intents (the caller drops the rest), that each kind was offered and that every
 * message it names is in the context pack.
 */
export function checkReply(
  text: string,
  context: CheckContext,
  maxIntents: number
): CheckedReply {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, failures: [{ code: "invalid_json", path: "$" }] }
  }
  const result = validateIntentResult(parsed)
  if (!result.ok)
    return {
      ok: false,
      failures: result.errors.map((error) => ({
        code: "schema_mismatch",
        path: pathOf(error),
      })),
    }
  if (result.value.result === "none")
    return { ok: true, intents: [], note: result.value.reason }

  const intents = result.value.intents
  const failures = intents.slice(0, maxIntents).flatMap((intent, i) => {
    const at = `$.intents[${String(i)}]`
    if (!context.kinds.has(intent.kind))
      return [{ code: "kind_not_offered", path: `${at}.kind` }]
    return [
      ...referenceFailures(intent, at, context),
      ...todoFailures(intent, at, context.todoIds ?? new Set()),
      ...(context.isAppleEvent === undefined
        ? []
        : appleEventFailures(intent, at, context.isAppleEvent)),
      ...appleUpdateFailures(intent, at, context.appleUpdates ?? []),
      ...appleCreateFailures(intent, at, context),
      ...appleCompleteFailures(
        intent,
        at,
        context.appleReminderIds ?? new Set()
      ),
      ...(context.draft === undefined
        ? []
        : draftFailures(intent, at, context.draft)),
      ...(context.memories === undefined
        ? []
        : memoryFailures(intent, at, context.memories)),
    ]
  })
  return failures.length === 0 ? { ok: true, intents } : { ok: false, failures }
}
