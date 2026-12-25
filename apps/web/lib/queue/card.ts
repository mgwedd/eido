import type { GateIntentHistory, GateRejectReason } from "@eido/schemas"
import { mailAccountLabel } from "@/lib/connectors"
import type { ChoiceSource } from "@/lib/queue/edit"
import {
  repliesChoice,
  repliesLess,
  repliesWords,
  type RepliesMost,
} from "@/lib/queue/email-replies"
import { DOMAIN_LABELS, recipientDomains } from "@/lib/queue/recipient-domains"
import { describeKind, kindAction } from "@/lib/today"

export type CardField = {
  label: string
  value: string
  /** A long text block (an email body) shown apart from the short fields. */
  block?: boolean
  /** `value` is an id in this list: the card shows the name core gives it. */
  source?: ChoiceSource
  /** `value` is a Things to-do's id: the card can say what Things calls it. */
  todo?: true
  /** Something the owner should know about the value, in the card's own words. */
  remark?: string
  /** What an assistant hears of the replies: the card has a control for it in place of this row. */
  replies?: true
}

export type CardView = {
  /** "Email · Send": the connector and the action. */
  heading: string
  title: string
  fields: CardField[]
  /** The Things to-do the payload names by id. */
  todoId?: string
}

type Args = Readonly<Record<string, unknown>>

/** The parts of an intent payload the card shows; all but `args` stand beside it. */
type Payload = {
  args: Args
  connector?: unknown
  from?: unknown
  recipientDomains?: unknown
  replies?: unknown
  answers?: unknown
}

/** Only the remote assistant asks to hear replies. */
const REMOTE = "claude"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The payload's parts, or undefined when the text is not an intent payload. */
function parsePayload(payload: string): Payload | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  return {
    args: isRecord(parsed["args"]) ? parsed["args"] : {},
    connector: parsed["connector"],
    from: parsed["from"],
    recipientDomains: parsed["recipientDomains"],
    replies: parsed["replies"],
    answers: parsed["answers"],
  }
}

/** The target message, never a rationale or another contextual document. */
export function mailMessageSha256(
  kind: string,
  payload: string
): string | undefined {
  if (kind !== "email.reply" && kind !== "email.forward") return undefined
  const sha256 = parsePayload(payload)?.args["messageSha256"]
  return typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256)
    ? sha256
    : undefined
}

const isThings = (kind: string): boolean => kind.startsWith("things.")

/** Text from an unknown payload value, never markup: arrays are comma joined. */
function plain(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number") return String(value)
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (Array.isArray(value)) return value.map(plain).join(", ")
  return JSON.stringify(value)
}

const TIME_FIELDS = new Set(["start", "end", "due", "modifiedAt"])
const DAY_FIELDS = new Set(["when", "deadline"])

const DATE: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
}

/**
 * A time in the device's zone, with the zone named. An all-day event's start and end are dates, read
 * as written; an Apple event's end date is the day after its last, so the last day is shown.
 */
function timeText(kind: string, key: string, text: string, args: Args): string {
  const allDay = args["allDay"] === true && (key === "start" || key === "end")
  const at = new Date(allDay ? `${text.slice(0, 10)}T00:00:00Z` : text)
  if (Number.isNaN(at.getTime())) return text
  if (!allDay)
    return new Intl.DateTimeFormat("en-US", {
      ...DATE,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(at)
  if (key === "end" && kind.startsWith("apple."))
    at.setUTCDate(at.getUTCDate() - 1)
  return new Intl.DateTimeFormat("en-US", { ...DATE, timeZone: "UTC" }).format(
    at
  )
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

const WHEN_WORDS: Readonly<Record<string, string>> = {
  today: "Today",
  tomorrow: "Tomorrow",
  evening: "This evening",
  anytime: "Anytime",
  someday: "Someday",
}

/** A Things date: a calendar day as written, or one of Things' own words. Anything else stays as sent. */
function dayText(text: string): string {
  if (text === "") return "None"
  if (Object.hasOwn(WHEN_WORDS, text)) return WHEN_WORDS[text] ?? text
  const at = new Date(`${text}T00:00:00Z`)
  return DATE_ONLY.test(text) && !Number.isNaN(at.getTime())
    ? new Intl.DateTimeFormat("en-US", { ...DATE, timeZone: "UTC" }).format(at)
    : text
}

const pad = (value: number) => String(value).padStart(2, "0")

/** Said beside a day to schedule for that is over on this device: approving still runs as signed. */
function passedRemark(
  kind: string,
  key: string,
  value: unknown,
  now: Date
): string | undefined {
  if (!isThings(kind) || key !== "when") return undefined
  if (typeof value !== "string" || !DATE_ONLY.test(value)) return undefined
  const today = `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return value < today ? "This date has passed" : undefined
}

/** "INBOX, Work": the labels each message gets back, one message after another. */
function priorLabelsText(value: unknown): string {
  if (!Array.isArray(value)) return plain(value)
  return value
    .map((entry) => (isRecord(entry) ? plain(entry["labels"]) : plain(entry)))
    .join("; ")
}

function fieldText(kind: string, key: string, args: Args): string {
  const value = args[key]
  if (isThings(kind) && typeof value === "string" && DAY_FIELDS.has(key))
    return dayText(value)
  if (key === "priorLabels") return priorLabelsText(value)
  if (typeof value === "string" && TIME_FIELDS.has(key))
    return timeText(kind, key, value, args)
  if (Array.isArray(value) && value.length === 0) return "None"
  return plain(value)
}

const LABELS: Readonly<Record<string, string>> = {
  to: "To",
  cc: "Cc",
  bcc: "Bcc",
  subject: "Subject",
  body: "Message",
  note: "Note",
  start: "Starts",
  end: "Ends",
  allDay: "All day",
  entity: "Calendar",
  calendarId: "Calendar",
  listId: "List",
  modifiedAt: "Last changed",
  category: "Category",
  location: "Where",
  description: "Notes",
  guests: "Guests",
  title: "Title",
  due: "Due",
  notes: "Notes",
  list: "List",
  root: "Folder",
  path: "Path",
  toPath: "Move to",
  newName: "New name",
  content: "Content",
  messageIds: "Messages",
  messageId: "Message",
  inReplyToMessageId: "Replies to message",
  draftId: "Saved draft",
  add: "Add labels",
  remove: "Remove labels",
  read: "Mark as read",
  replyAll: "Reply to all",
  eventUid: "Event",
  conversation: "Conversation",
  service: "Service",
  text: "Message",
  when: "When",
  deadline: "Deadline",
  tags: "Tags",
  checklist: "Checklist",
  project: "Project",
  area: "Area",
  sourceIntentId: "Undoes action",
  priorLabels: "Labels to restore",
}

/** "To-do ID": an id, or a field whose name means something else for this kind. */
function labelFor(kind: string, key: string): string {
  if (key === "id") {
    if (isThings(kind)) return "To-do ID"
    if (kind === "apple.event_update") return "Event ID"
    if (kind === "apple.reminder_complete") return "Reminder ID"
  }
  if (key === "text" && isThings(kind)) return "To-do"
  return LABELS[key] ?? key
}

/** Fields never shown: a hash of the target message says nothing to the reader. */
const HIDDEN = new Set(["messageSha256"])

/** Fields that hold an id, and the list that names it. */
const SOURCES: Readonly<Record<string, ChoiceSource>> = {
  calendarId: "calendars",
  listId: "reminderLists",
}

const BLOCK_FIELDS = new Set([
  "body",
  "content",
  "description",
  "notes",
  "note",
  "text",
])

/** Shown first, in this order; every other field follows in payload order. */
const ORDER = [
  "to",
  "cc",
  "bcc",
  "subject",
  "title",
  "start",
  "end",
  "allDay",
  "entity",
  "calendarId",
  "location",
  "guests",
]

function titleFor(kind: string, args: Args): string {
  const subject = typeof args["subject"] === "string" ? args["subject"] : ""
  const title = typeof args["title"] === "string" ? args["title"] : ""
  const to = plain(args["to"] ?? "")
  switch (kind) {
    case "email.send":
    case "email.draft":
      return to ? `Email to ${to}` : "Email"
    case "email.reply":
      return to ? `Reply to ${to}` : "Reply"
    case "email.forward":
      return to ? `Forward to ${to}` : "Forward"
    case "messages.send":
      return to ? `Message to ${to}` : "Message"
    case "email.label":
    case "email.archive":
    case "email.markRead":
    case "email.trash":
    case "email.untrash":
      return `${kindAction(kind)} ${plain(args["messageIds"] ?? "").split(", ").length} message(s)`
    case "calendar.create":
    case "apple.event_create":
      return title ? `Create event: ${title}` : "Create event"
    case "calendar.edit":
    case "apple.event_update":
      return title ? `Change event: ${title}` : "Change event"
    case "calendar.delete":
      return "Cancel event"
    case "reminder.create":
    case "apple.reminder_create":
      return title ? `Create reminder: ${title}` : "Create reminder"
    case "things.add_todo":
    case "things.update_todo":
    case "things.schedule_todo":
    case "things.complete_todo":
    case "things.cancel_todo":
    case "things.add_project":
      return title || kindAction(kind)
    case "confirm.field": {
      const field =
        typeof args["field"] === "string"
          ? args["field"].replace(/_/g, " ")
          : "field"
      const val =
        typeof args["value"] === "object" && args["value"] !== null
          ? plain(
              (args["value"] as Record<string, unknown>)["typed"] ??
                (args["value"] as Record<string, unknown>)["raw"] ??
                ""
            )
          : ""
      const doc =
        typeof args["documentTitle"] === "string"
          ? `${args["documentTitle"]} `
          : ""
      return `Confirm ${doc}${field}: ${val}`
    }
    default:
      return subject || describeKind(kind)
  }
}

/** Kinds the owner reads as an email of theirs, so the card says which account it is from. */
const NAMES_ACCOUNT = new Set([
  "email.send",
  "email.draft",
  "email.reply",
  "email.forward",
])

/**
 * The account an email is sent from: its address when the payload names one, else the connector.
 * A payload of any other kind that names an address shows it too. None when it names neither.
 */
function fromField(kind: string, payload: Payload): CardField[] {
  const { connector, from } = payload
  if (from === undefined && !NAMES_ACCOUNT.has(kind)) return []
  const value = mailAccountLabel(
    connector === undefined ? undefined : plain(connector),
    from === undefined ? undefined : plain(from)
  )
  return value === "" ? [] : [{ label: "From", value }]
}

/** Who an email goes to: how Eido counts their domains is shown right after these. */
const RECIPIENTS = ["to", "cc", "bcc"]

/** One row for each domain an email from Claude goes to, with how Eido counts it. */
const domainFields = (payload: Payload): CardField[] =>
  recipientDomains(payload.recipientDomains).map(({ domain, kind }) => ({
    label: "Domain",
    value: `${domain}: ${DOMAIN_LABELS[kind]}`,
  }))

/** What the gate says of a change beside its payload. */
type Beside = { party?: string; repliesMost?: RepliesMost }

/**
 * What an assistant hears of the replies to an email, and the conversation the email goes on with.
 * A choice this version cannot read is shown as it is written, since it is signed.
 */
function repliesFields(
  { replies, answers }: Payload,
  { party = REMOTE, repliesMost }: Beside
): CardField[] {
  const choice = repliesChoice(replies)
  const less =
    choice === undefined ? undefined : repliesLess(party, choice, repliesMost)
  return [
    ...(answers === undefined
      ? []
      : [
          {
            label: "Conversation",
            value: "An answer in one whose replies Claude hears",
          },
        ]),
    ...(replies === undefined
      ? []
      : choice === undefined
        ? [{ label: "Replies", value: plain(replies) }]
        : [
            {
              label: "Replies",
              value: repliesWords(party, choice),
              replies: true as const,
              ...(less === undefined ? {} : { remark: less }),
            },
          ]),
  ]
}

/**
 * The card as a pure function of the stored payload text: a fixed title per kind, the account an
 * email is from, how Eido counts each domain it goes to, what is heard of its replies, and one
 * labelled field per payload argument. Nothing is interpreted as markup and no argument is hidden
 * (apart from message hashes and ids), so what is shown is what is signed.
 * Returns undefined when the payload cannot be read, so the card has no Approve.
 */
export function buildCard(
  kind: string,
  payload: string,
  now: Date = new Date(),
  beside: Beside = {}
): CardView | undefined {
  const parsed = parsePayload(payload)
  if (parsed === undefined) return undefined
  const { args } = parsed
  const keys = Object.keys(args).filter((key) => !HIDDEN.has(key))
  keys.sort((a, b) => {
    const ia = ORDER.indexOf(a)
    const ib = ORDER.indexOf(b)
    return (ia === -1 ? ORDER.length : ia) - (ib === -1 ? ORDER.length : ib)
  })
  const id = args["id"]
  const todoId = isThings(kind) && typeof id === "string" ? id : undefined
  const field = (key: string): CardField => {
    const source = SOURCES[key]
    const remark = passedRemark(kind, key, args[key], now)
    return {
      label: labelFor(kind, key),
      value: fieldText(kind, key, args),
      ...(BLOCK_FIELDS.has(key) ? { block: true } : {}),
      ...(source ? { source } : {}),
      ...(key === "id" && todoId !== undefined ? { todo: true } : {}),
      ...(remark === undefined ? {} : { remark }),
    }
  }
  return {
    heading: describeKind(kind),
    title: titleFor(kind, args),
    ...(todoId === undefined ? {} : { todoId }),
    fields: [
      ...fromField(kind, parsed),
      ...keys.filter((key) => RECIPIENTS.includes(key)).map(field),
      ...domainFields(parsed),
      ...keys.filter((key) => !RECIPIENTS.includes(key)).map(field),
      ...repliesFields(parsed, beside),
    ],
  }
}

/** "Waiting" starts at the first pending entry, or the intent's creation time. */
export function waitingSince(
  history: GateIntentHistory | undefined,
  createdAt: string
): string {
  const pending = history?.entries.find((entry) => entry.to === "pending")
  return pending?.at ?? createdAt
}

export type HistoryRow = {
  key: string
  time: string
  iso: string
  change: string
  actor: string
  reason?: string
}

const ACTORS: Readonly<Record<string, string>> = {
  "data-plane": "Agent",
  policy: "Policy",
  approver: "You",
  executor: "Eido",
  system: "System",
}

/**
 * Oldest first, as the gate sends it. An undo is an executed to executed entry. The entry that
 * created an edited intent carries the reason `edited`; `editedFrom` (the original's id, from
 * the pending list) names which intent it replaced.
 */
export function historyRows(
  history: GateIntentHistory,
  formatTime: (iso: string) => string,
  editedFrom?: string
): HistoryRow[] {
  return history.entries.map((entry, index) => {
    const undo = entry.from === "executed" && entry.to === "executed"
    const creation = entry.from === null && entry.reason === "edited"
    const reason =
      creation && editedFrom ? `edited from ${editedFrom}` : entry.reason
    return {
      key: `${entry.at}-${index}`,
      time: formatTime(entry.at),
      iso: entry.at,
      change: undo
        ? "undone"
        : entry.from === null
          ? entry.to
          : `${entry.from} to ${entry.to}`,
      actor: ACTORS[entry.actor] ?? entry.actor,
      ...(reason ? { reason } : {}),
    }
  })
}

export const REJECT_REASONS: readonly {
  code: GateRejectReason
  label: string
}[] = [
  { code: "wrong_recipient", label: "Wrong recipient" },
  { code: "wrong_content", label: "Wrong content" },
  { code: "wrong_tone", label: "Wrong tone" },
  { code: "wrong_time", label: "Wrong time" },
  { code: "not_needed", label: "Not needed" },
  { code: "other", label: "Other" },
]

/** The swipe commits past this many pixels, and labels show past the lower one. */
const SWIPE_COMMIT_PX = 110
const SWIPE_LABEL_PX = 40

/** How far a press must move sideways, in px, before it is a swipe and no longer a click. */
export const SWIPE_START_PX = 8

/**
 * The card's transform while a finger drags it. It follows the finger and tilts dx/24 degrees,
 * then springs back over 200ms. With reduced motion it only follows the finger: no tilt and
 * no spring, so releasing snaps it back at once.
 */
export function swipeStyle(
  dx: number,
  dragging: boolean,
  reducedMotion: boolean
): { transform?: string; transition?: string } {
  const transform = dx
    ? reducedMotion
      ? `translateX(${dx}px)`
      : `translateX(${dx}px) rotate(${dx / 24}deg)`
    : undefined
  const transition = dragging || reducedMotion ? undefined : "transform 200ms"
  return {
    ...(transform ? { transform } : {}),
    ...(transition ? { transition } : {}),
  }
}

export type SwipeOutcome = "approve" | "reject" | "none"

export function swipeOutcome(dx: number): SwipeOutcome {
  if (dx >= SWIPE_COMMIT_PX) return "approve"
  if (dx <= -SWIPE_COMMIT_PX) return "reject"
  return "none"
}

export function swipeLabel(dx: number): "Approve" | "Reject" | null {
  if (dx >= SWIPE_LABEL_PX) return "Approve"
  if (dx <= -SWIPE_LABEL_PX) return "Reject"
  return null
}

export type ConfirmFieldCardData = {
  extractionId: string
  field: "action" | "party" | "reference_number" | "amount" | "due_date"
  value: {
    raw: string
    typed?: string | number | { amount_minor: number; currency: string } | null
  }
  source: {
    docSha256: string
    messageId?: string
    page?: number
    line?: number
    start: number
    end: number
  }
  confidence: number
  threshold: number
  documentTitle?: string
  documentSource?: string
  contextSources?: string[]
  contextPackId?: string
}

export function parseConfirmField(
  payload: string
): ConfirmFieldCardData | undefined {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "kind" in parsed &&
      parsed.kind === "confirm.field" &&
      "args" in parsed &&
      typeof parsed.args === "object" &&
      parsed.args !== null
    ) {
      return parsed.args as ConfirmFieldCardData
    }
  } catch {}
  return undefined
}
