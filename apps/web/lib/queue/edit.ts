import type { EmailRepliesChoice, GateEditRequest } from "@eido/schemas"
import { mailAccountValue, parseMailAccount } from "@/lib/queue/mail-account"
import { recipientDomains, stillUsed } from "@/lib/queue/recipient-domains"

export type EditField = {
  key: string
  label: string
  /**
   * "list" is a comma separated list of strings, "tags" is the same list shown as chips, "block"
   * is long text, "datetime" is an RFC 3339 time shown as the device's local date and time,
   * "date" is a calendar date (yyyy-mm-dd), "toggle" is a boolean switch ("true" or "false"),
   * "when" is the Things schedule (today, this evening, someday or a date), "checklist" is a list
   * of to-do items whose value is a JSON array of strings (empty text for none), "filename" is
   * the last segment of a path, "choice" is one of the options its `source` lists and "domain" is
   * how eido counts one domain the email goes to: "business" or "personal".
   */
  type:
    | "text"
    | "list"
    | "tags"
    | "block"
    | "datetime"
    | "date"
    | "toggle"
    | "when"
    | "checklist"
    | "filename"
    | "choice"
    | "domain"
  /**
   * What a "choice" lists: the writable Apple calendars, the Apple reminder lists, the folders of
   * the approved file root named by `root`, or the accounts eido can send mail from. A calendar or
   * list's value is its id; a folder's value is its path relative to the root, empty for the root
   * itself; an account's value holds both its connector and its address (`mail-account.ts`).
   */
  source?: ChoiceSource
  /** The approved file root a "folders" choice lists, from the payload's `root`. */
  root?: string
  /** Fields that share a group sit together under one legend, for example "When". */
  group?: "When" | "How eido counts each domain"
  /** The payload may leave it out: the form still offers it, empty, so the owner can add it. */
  optional?: boolean
  /** A "when" field that also offers This evening: only a to-do or project being added can take it. */
  evening?: boolean
  /** An all-day event keeps only the date of this field; the form shows a date picker then. */
  followsAllDay?: boolean
  initial: string
}

export type ChoiceSource =
  "calendars" | "reminderLists" | "folders" | "mailAccounts"

type FieldSpec = Omit<EditField, "initial" | "root">

/** The key of the switch that turns a form's Starts and Ends into dates. */
export const ALL_DAY_KEY = "allDay"

const TO: FieldSpec = { key: "to", label: "To", type: "list" }
const CC: FieldSpec = { key: "cc", label: "Cc", type: "list", optional: true }
const BCC: FieldSpec = {
  key: "bcc",
  label: "Bcc",
  type: "list",
  optional: true,
}
const SUBJECT: FieldSpec = { key: "subject", label: "Subject", type: "text" }
/** Offered only when the payload names the address it is sent from. */
const FROM: FieldSpec = {
  key: "from",
  label: "From",
  type: "choice",
  source: "mailAccounts",
}
const MESSAGE: FieldSpec = { key: "body", label: "Message", type: "block" }
const TITLE: FieldSpec = { key: "title", label: "Title", type: "text" }
const NOTES: FieldSpec = {
  key: "notes",
  label: "Notes",
  type: "block",
  optional: true,
}
const CALENDAR_EVENT: readonly FieldSpec[] = [
  { key: "start", label: "Starts", type: "datetime", group: "When" },
  { key: "end", label: "Ends", type: "datetime", group: "When" },
  { key: "guests", label: "Attendees", type: "list" },
  { key: "description", label: "Notes", type: "block" },
]
const APPLE_EVENT: readonly FieldSpec[] = [
  TITLE,
  {
    key: "start",
    label: "Starts",
    type: "datetime",
    group: "When",
    followsAllDay: true,
  },
  {
    key: "end",
    label: "Ends",
    type: "datetime",
    group: "When",
    followsAllDay: true,
  },
  { key: ALL_DAY_KEY, label: "All day", type: "toggle" },
  { key: "calendarId", label: "Calendar", type: "choice", source: "calendars" },
  { key: "location", label: "Location", type: "text", optional: true },
  NOTES,
]
const WHEN: FieldSpec = {
  key: "when",
  label: "When",
  type: "when",
  optional: true,
}
/** When for an item being added: the executor can also put it in This evening. */
const WHEN_ON_ADD: FieldSpec = { ...WHEN, evening: true }
const CHECKLIST: FieldSpec = {
  key: "checklist",
  label: "Checklist",
  type: "checklist",
  optional: true,
}
const DEADLINE: FieldSpec = {
  key: "deadline",
  label: "Deadline",
  type: "date",
  optional: true,
}
const TAGS: FieldSpec = {
  key: "tags",
  label: "Tags",
  type: "tags",
  optional: true,
}
const AREA: FieldSpec = {
  key: "area",
  label: "Area",
  type: "text",
  optional: true,
}

/**
 * The designed edit forms. Every kind that is not here has no form, so its card has no Edit.
 * The Calendar, List and Folder pickers read their options from core and From from the gate (see
 * edit-choices.ts); a
 * file.move edit changes only the folder and keeps the file name. Things: This evening is add-only by
 * design (the gate holds no Things auth token, and the schemas reject it on
 * things.update_todo and things.schedule_todo), so only a to-do or project being added offers it, and
 * Checklist only on add_todo, as designed.
 */
const FORMS: Readonly<Record<string, readonly FieldSpec[]>> = {
  "email.send": [FROM, TO, CC, BCC, SUBJECT, MESSAGE],
  "email.reply": [TO, MESSAGE],
  "email.draft": [TO, CC, BCC, SUBJECT, MESSAGE],
  "email.forward": [
    TO,
    { key: "note", label: "Note", type: "block", optional: true },
  ],
  "calendar.create": CALENDAR_EVENT,
  "calendar.edit": CALENDAR_EVENT,
  "apple.event_create": APPLE_EVENT,
  "apple.event_update": APPLE_EVENT,
  "apple.reminder_create": [
    TITLE,
    { key: "due", label: "Due", type: "datetime", optional: true },
    { key: "listId", label: "List", type: "choice", source: "reminderLists" },
    NOTES,
  ],
  "file.create": [
    { key: "path", label: "File name", type: "filename" },
    { key: "content", label: "Content", type: "block" },
  ],
  "file.rename": [{ key: "newName", label: "New name", type: "text" }],
  "file.move": [
    { key: "toPath", label: "Folder", type: "choice", source: "folders" },
  ],
  "things.add_todo": [
    { ...TITLE, optional: true },
    NOTES,
    WHEN_ON_ADD,
    DEADLINE,
    TAGS,
    CHECKLIST,
  ],
  "things.add_project": [TITLE, NOTES, WHEN_ON_ADD, DEADLINE, TAGS, AREA],
  "things.schedule_todo": [{ ...WHEN, optional: false }],
  "things.update_todo": [
    { ...TITLE, optional: true },
    NOTES,
    WHEN,
    DEADLINE,
    TAGS,
    { key: "list", label: "List", type: "text", optional: true },
    { key: "project", label: "Project", type: "text", optional: true },
    AREA,
  ],
}

/** True when the kind has a designed edit form, so its card offers Edit. */
export const hasEditForm = (kind: string): boolean => Object.hasOwn(FORMS, kind)

/** `whole` is the payload as signed: `connector`, `from` and `sensitivity` stand beside `args`. */
type Parsed = {
  kind: string
  args: Record<string, unknown>
  whole: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string")

function parse(payload: string): Parsed | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || typeof parsed["kind"] !== "string") return undefined
  const args = parsed["args"]
  return isRecord(args)
    ? { kind: parsed["kind"], args, whole: parsed }
    : undefined
}

const pad = (value: number) => String(value).padStart(2, "0")

/** "2026-11-01T10:00:00-04:00" as the device's local "2026-11-01T10:00", the datetime-local format. */
export function toLocalInput(rfc3339: string): string | undefined {
  const date = new Date(rfc3339)
  if (Number.isNaN(date.getTime())) return undefined
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * A datetime-local value as RFC 3339 with the device's UTC offset on that date. A value that is
 * not a local date and time is returned as it is, so the gate refuses it instead of the form
 * inventing a time.
 */
export function fromLocalInput(local: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
  if (match === null) return local
  const [, year, month, day, hour, minute] = match
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute)
  )
  const offset = -date.getTimezoneOffset()
  const sign = offset < 0 ? "-" : "+"
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** The folder part of a path relative to a root: empty for a file directly in the root. */
const parentFolder = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""

function initialValue(
  spec: FieldSpec,
  value: unknown,
  args: Readonly<Record<string, unknown>>
): string | undefined {
  if (value === undefined) return spec.optional === true ? "" : undefined
  switch (spec.type) {
    case "list":
    case "tags":
      return isStringList(value) ? value.join(", ") : undefined
    case "toggle":
      return typeof value === "boolean" ? String(value) : undefined
    case "checklist":
      return isStringList(value)
        ? value.length === 0
          ? ""
          : JSON.stringify(value)
        : undefined
    case "datetime": {
      if (typeof value !== "string") return undefined
      // An all-day event's start and end are dates: read them as written, not shifted to this device.
      const allDay = spec.followsAllDay === true && args[ALL_DAY_KEY] === true
      const date = allDay ? /^(\d{4}-\d{2}-\d{2})/.exec(value)?.[1] : undefined
      return date === undefined ? toLocalInput(value) : `${date}T00:00`
    }
    case "date":
      // Free text such as "tomorrow" cannot be shown in a date picker, so it gets no field.
      return typeof value === "string" && DATE_ONLY.test(value)
        ? value
        : undefined
    case "filename":
      return typeof value === "string"
        ? (value.split("/").at(-1) ?? "")
        : undefined
    case "choice":
      if (typeof value !== "string") return undefined
      return spec.source === "folders" ? parentFolder(value) : value
    default:
      return typeof value === "string" ? value : undefined
  }
}

const DOMAIN_KEY = "domain:"

/** One choice for each domain on the card. A mail provider has none: it is always personal. */
const domainFields = (whole: Record<string, unknown>): EditField[] =>
  recipientDomains(whole["recipientDomains"]).flatMap(({ domain, kind }) =>
    kind === "provider"
      ? []
      : [
          {
            key: `${DOMAIN_KEY}${domain}`,
            label: domain,
            type: "domain",
            group: "How eido counts each domain",
            initial: kind,
          },
        ]
  )

/**
 * The fields the owner can change before approving: the kind's designed fields that the payload
 * carries, and its optional ones even when the payload left them out. Empty for a kind with no
 * designed form or a payload that cannot be read.
 */
export function editableFields(payload: string): EditField[] {
  const parsed = parse(payload)
  if (parsed === undefined) return []
  const fields = (FORMS[parsed.kind] ?? []).flatMap((spec): EditField[] => {
    const initial =
      spec.source === "mailAccounts"
        ? mailAccountValue(parsed.whole["connector"], parsed.whole["from"])
        : initialValue(spec, parsed.args[spec.key], parsed.args)
    if (initial === undefined) return []
    if (spec.source !== "folders") return [{ ...spec, initial }]
    // The folders listed are those of the file's own approved root; without it there is none to list.
    const root = parsed.args["root"]
    return typeof root === "string" && root !== ""
      ? [{ ...spec, initial, root }]
      : []
  })
  // Right after the recipients they are about.
  const at = fields.findIndex((field) => field.key === SUBJECT.key)
  return at === -1
    ? fields
    : [
        ...fields.slice(0, at),
        ...domainFields(parsed.whole),
        ...fields.slice(at),
      ]
}

function splitList(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
}

/** Everything a field's text needs besides itself to become an argument. */
type ConvertContext = {
  /** The original arguments, for the folder of a file path. */
  args: Readonly<Record<string, unknown>>
  /** The All day switch as it stands in the form. */
  allDay: boolean
}

function convert(
  field: EditField,
  text: string,
  context: ConvertContext
): unknown {
  switch (field.type) {
    case "list":
    case "tags":
      return splitList(text)
    case "toggle":
      return text === "true"
    case "checklist": {
      const items: unknown = text === "" ? [] : JSON.parse(text)
      return isStringList(items) ? items : []
    }
    case "datetime": {
      if (text === "") return text
      return fromLocalInput(
        field.followsAllDay === true && context.allDay
          ? `${text.slice(0, 10)}T00:00`
          : text
      )
    }
    case "filename": {
      const path = context.args[field.key]
      const folder =
        typeof path === "string" && path.includes("/")
          ? path.slice(0, path.lastIndexOf("/") + 1)
          : ""
      return `${folder}${text}`
    }
    case "choice": {
      if (field.source !== "folders") return text
      const path = context.args[field.key]
      const name =
        typeof path === "string" ? (path.split("/").at(-1) ?? "") : ""
      return text === "" ? name : `${text}/${name}`
    }
    default:
      return text
  }
}

/**
 * An optional single value the owner empties is taken out of the arguments, so the executor
 * never receives an empty time, date or text. A list is sent empty, as the owner chose.
 */
const removedWhenEmpty = (field: EditField) =>
  field.optional === true &&
  field.type !== "list" &&
  field.type !== "tags" &&
  field.type !== "toggle"

/**
 * The whole edited intent: the original payload with the changed values in place. A field left as
 * it was keeps its original value exactly, and what the form does not show (the connector, the
 * sensitivity mark, ids, hashes, flags) is kept as it was. Another From account sets the connector
 * and the address together. How eido counts a domain stays only while the email goes there: one
 * the owner types here was not on the card, so it carries no answer. Switching All day rewrites Starts and Ends too, so
 * the pair stays a valid all-day or timed event. Emptying an optional field removes it. `replies`
 * is what the owner set on the card itself.
 */
export function buildEditedIntent(
  payload: string,
  values: Readonly<Record<string, string>>,
  replies?: EmailRepliesChoice
): GateEditRequest["intent"] | undefined {
  const parsed = parse(payload)
  if (parsed === undefined) return undefined
  const fields = editableFields(payload)
  const allDayField = fields.find((field) => field.key === ALL_DAY_KEY)
  const allDay =
    allDayField === undefined
      ? false
      : (values[ALL_DAY_KEY] ?? allDayField.initial) === "true"
  const allDayChanged =
    allDayField !== undefined && isChanged(allDayField, values)
  const args: Record<string, unknown> = { ...parsed.args }
  let account: { connector: string; from: string } | undefined
  for (const field of fields) {
    const text = values[field.key] ?? field.initial
    const rewrite =
      text !== field.initial || (field.followsAllDay === true && allDayChanged)
    if (!rewrite || field.type === "domain") continue
    if (field.source === "mailAccounts") {
      account = parseMailAccount(text)
      continue
    }
    if (text === "" && removedWhenEmpty(field)) delete args[field.key]
    else args[field.key] = convert(field, text, { args: parsed.args, allDay })
  }
  const { recipientDomains: shown, ...whole } = parsed.whole
  const domains = stillUsed(recipientDomains(shown), args).map((entry) => {
    const picked = values[`${DOMAIN_KEY}${entry.domain}`]
    return entry.kind !== "provider" &&
      (picked === "business" || picked === "personal")
      ? { ...entry, kind: picked }
      : entry
  })
  return {
    ...whole,
    ...account,
    ...(replies === undefined ? {} : { replies }),
    ...(domains.length === 0 ? {} : { recipientDomains: domains }),
    args,
  }
}

/** True when the field's value differs from what the card shows. */
export const isChanged = (
  field: EditField,
  values: Readonly<Record<string, string>>
) => (values[field.key] ?? field.initial) !== field.initial

/** True when any value differs from what the card shows. */
export function hasEdits(
  payload: string,
  values: Readonly<Record<string, string>>
): boolean {
  return editableFields(payload).some((field) => isChanged(field, values))
}

/** What the editor shows when the gate refused the edit or could not be reached. */
export type EditRefusal = {
  message: string
  /** The gate's own words, shown under the message. */
  detail?: string
  /** The fields and Sign and approve are disabled: no edit of this request can pass. */
  locked: boolean
  /** Offer Retry, which sends the same values again. */
  retry: boolean
}

/** The editor's alert for an edit the gate refused. */
export function editRefusal(failure: {
  code: string
  message: string
}): EditRefusal {
  switch (failure.code) {
    case "tier_changed":
      return {
        message:
          "This edit needs another kind of approval, so it was not saved. Turn it down and ask again.",
        locked: false,
        retry: false,
      }
    case "invalid_request":
      return {
        message: "eido could not accept this edit.",
        detail: failure.message,
        locked: false,
        retry: false,
      }
    case "forbidden":
      return {
        message: "You can’t edit this one.",
        locked: true,
        retry: false,
      }
    case "network":
      return {
        message: "No connection to your Mac. Your edit is kept.",
        locked: false,
        retry: true,
      }
    default:
      return { message: failure.message, locked: false, retry: false }
  }
}
