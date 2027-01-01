import {
  validateIntent,
  type ConfirmFieldIntent,
  type GateApprovalAboutEvent,
  type GateRejectReason,
} from "@eido/schemas"
import { partyName } from "@/lib/activity-runs"
import { mailAccountLabel } from "@/lib/connectors"
import { readSort } from "@/lib/inbox/approval"
import { changeWords, clearWords, emails } from "@/lib/inbox/words"
import type { ChoiceSource } from "@/lib/queue/edit"
import {
  repliesChoice,
  repliesLess,
  repliesWords,
  type RepliesMost,
} from "@/lib/queue/email-replies"
import { foldList } from "@/lib/queue/fold"
import {
  DOMAIN_LABELS,
  domainOf,
  recipientDomains,
} from "@/lib/queue/recipient-domains"
import { describeKind, kindAction } from "@/lib/today"

/** One file a payload carries, as it names it. */
export type CardFile = {
  name: string
  mime?: string
  size?: number
  /** The app's own document for it, when it can show one. */
  documentId?: string
}

export type CardField = {
  label: string
  value: string
  /** A long text block (an email body) shown apart from the short fields. */
  block?: boolean
  /** The same value as a list, one line each: people, checklist items, messages. */
  items?: readonly string[]
  /** What stands beside each item, and in `value`: how eido counts an address's domain. */
  notes?: readonly (string | undefined)[]
  /** The files it carries, one row each. */
  files?: readonly CardFile[]
  /** `value` is an id in this list: the card shows the name core gives it. */
  source?: ChoiceSource
  /** `value` is a Things to-do's id: the card can say what Things calls it. */
  todo?: true
  /** Something the owner should know about the value, in the card's own words. */
  remark?: string
  /** The Contacts name signed with a text's recipient; shown beside `value`, never alone. */
  name?: string
  /** What an assistant hears of the replies: the card has a control for it in place of this row. */
  replies?: true
}

export type CardView = {
  /** "Email · Send": the connector and the action. */
  heading: string
  title: string
  /** The title of a card that names the document itself. */
  short?: string
  fields: CardField[]
  /** The Things to-do the payload names by id. */
  todoId?: string
}

type Args = Readonly<Record<string, unknown>>

/** An intent payload: `args`, and everything that stands beside it. */
type Payload = { args: Args; beside: Args }

/** Only the remote assistant asks to hear replies. */
const REMOTE = "claude"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The payload's parts, or undefined when the text is not an intent payload. */
export function parsePayload(payload: string): Payload | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const { args, ...beside } = parsed
  return isRecord(args)
    ? { args, beside }
    : { args: {}, beside: args === undefined ? beside : { ...beside, args } }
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

/**
 * When an event is, on one line, when its start and end can be read and stand in order. Otherwise
 * each stays a field of its own, as it was sent.
 */
function whenText(kind: string, args: Args): string | undefined {
  const { start, end } = args
  if (typeof start !== "string" || typeof end !== "string") return undefined
  const allDay = args["allDay"] === true
  const read = (text: string) =>
    new Date(allDay ? `${text.slice(0, 10)}T00:00:00Z` : text)
  const from = read(start)
  const to = read(end)
  if (allDay && kind.startsWith("apple.")) to.setUTCDate(to.getUTCDate() - 1)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return
  if (to < from) return undefined
  const format = new Intl.DateTimeFormat("en-US", {
    ...DATE,
    ...(allDay
      ? { timeZone: "UTC" }
      : { hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
  })
  const range = format.formatRange(from, to).replace(/\s*–\s*/u, " to ")
  return allDay ? `${range}, all day` : range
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

/**
 * What a value does beyond what it says: tags and a draft take something away, and a day to schedule
 * for may be over on this device, though approving still runs as signed.
 */
function remarkOn(
  kind: string,
  key: string,
  value: unknown,
  now: Date
): string | undefined {
  if (kind === "things.update_todo" && key === "tags")
    return "This replaces all the tags the to-do has now"
  if (kind === "email.send" && key === "draftId")
    return "Sending uses up this draft, so it leaves your drafts"
  if (!isThings(kind) || key !== "when") return undefined
  if (typeof value !== "string" || !DATE_ONLY.test(value)) return undefined
  const today = `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return value < today ? "This date has passed" : undefined
}

/** "m1: INBOX, Work": the labels one message gets back. */
const labelsText = (entry: unknown): string =>
  isRecord(entry) && Object.keys(entry).length === 2 && "labels" in entry
    ? `${plain(entry["messageId"] ?? "")}: ${plain(entry["labels"])}`
    : plain(entry)

function fieldText(kind: string, key: string, args: Args): string {
  const value = args[key]
  if (isThings(kind) && typeof value === "string" && DAY_FIELDS.has(key))
    return dayText(value)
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
  guests: "Invites",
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

const FILE_LABELS: Readonly<Record<string, string>> = {
  path: "File",
  root: "In",
}

/** A renamed or moved file: what it is, then what it becomes. */
const RENAMED_LABELS: Readonly<Record<string, string>> = {
  path: "Now",
  newName: "Becomes",
  toPath: "Becomes",
  root: "In",
}

/** "To-do ID": an id, or a field whose name means something else for this kind. */
function labelFor(kind: string, key: string): string {
  if (kind.startsWith("file.")) {
    const labels =
      kind === "file.rename" || kind === "file.move"
        ? RENAMED_LABELS
        : FILE_LABELS
    if (Object.hasOwn(labels, key)) return labels[key] ?? key
  }
  if (key === "id") {
    if (isThings(kind)) return "To-do ID"
    if (kind === "apple.event_update") return "Event ID"
    if (kind === "apple.reminder_complete") return "Reminder ID"
  }
  if (key === "text" && isThings(kind)) return "To-do"
  return Object.hasOwn(LABELS, key) ? (LABELS[key] ?? key) : key
}

/** The only arguments a card leaves out, each with why. */
export const NOT_SHOWN: Readonly<Record<string, string>> = {
  messageSha256:
    "A fingerprint of the message the card names; the gate checks it against that message.",
  listSha256:
    "A fingerprint of the list of messages the card counts; the gate checks it against that list.",
}

/** What the row for an answer leaves out, each with why. */
export const ANSWER_NOT_SHOWN: Readonly<Record<string, string>> = {
  conversation:
    "The id of the email the conversation began with, which the owner approved; it goes only to people that one went to.",
  messageId: "The id of the message it answers, for the mail program.",
  references: "The ids of the messages before that one, for the mail program.",
  threadId: "The id Gmail gives the conversation.",
}

/** Arguments that name several things, shown one a line. */
const LISTS = new Set([
  "to",
  "cc",
  "bcc",
  "guests",
  "checklist",
  "messageIds",
  "priorLabels",
])

const FILE_KEYS = new Set(["name", "mime", "size", "documentId"])

/** The files in a payload value, or undefined when it is anything else, or says more than a row can. */
function filesOf(value: unknown): CardFile[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const files: CardFile[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const { name, mime, size, documentId } = entry
    if (
      typeof name !== "string" ||
      !Object.keys(entry).every((key) => FILE_KEYS.has(key))
    )
      return undefined
    files.push({
      name,
      ...(typeof mime === "string" ? { mime } : {}),
      ...(typeof size === "number" ? { size } : {}),
      ...(typeof documentId === "string" ? { documentId } : {}),
    })
  }
  return files
}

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
  "path",
  "newName",
  "toPath",
  "root",
]

/** "a@example.invalid and 2 more". */
export function firstOf(value: unknown): string {
  if (value === undefined) return ""
  const all = Array.isArray(value) ? value.map(plain) : [plain(value)]
  const more = all.length > 1 ? ` and ${String(all.length - 1)} more` : ""
  return `${all[0] ?? ""}${more}`
}

/** The signed Contacts name of a text's recipient; undefined for any other kind or none. */
function recipientName(kind: string, args: Args): string | undefined {
  const name = args["name"]
  return kind === "messages.send" && typeof name === "string" && name !== ""
    ? name
    : undefined
}

/**
 * "Sam Rivera (+15555550101)": a text goes to the handle, so the name never stands without it. The
 * name is isolated, so that one written right to left cannot move the number after it.
 */
export const textRecipient = (name: string | undefined, to: string): string =>
  name === undefined ? to : `\u2068${name}\u2069 (${to})`

/** Whether a text's conversation id says no more than its service and who it goes to. */
const saysNoMore = ({ conversation, service, to }: Args): boolean =>
  typeof to === "string" &&
  [`any;-;${to}`, `${String(service)};-;${to}`].includes(String(conversation))

const fileName = (args: Args): string =>
  plain(args["path"] ?? "")
    .split("/")
    .at(-1) || "a file"

function messages(args: Args): string {
  const ids = args["messageIds"]
  const count = Array.isArray(ids) ? ids.length : 1
  return count === 1 ? "1 message" : `${String(count)} messages`
}

const fieldName = (args: Args): string =>
  plain(args["field"] ?? "a value").replace(/_/g, " ")

function titleFor(kind: string, args: Args): string {
  const subject = typeof args["subject"] === "string" ? args["subject"] : ""
  const title = typeof args["title"] === "string" ? args["title"] : ""
  // Copies counted, as the gate counts them for the row.
  const to = firstOf(
    [args["to"], args["cc"], args["bcc"]]
      .flat()
      .filter((one) => one !== undefined)
  )
  switch (kind) {
    case "email.send":
      return to ? `Email to ${to}` : "Email"
    case "email.draft":
      return to ? `Draft to ${to}` : "Draft"
    case "email.reply":
      return to ? `Reply to ${to}` : "Reply"
    case "email.forward":
      return to ? `Forward to ${to}` : "Forward"
    case "messages.send":
      return to
        ? `Text to ${textRecipient(recipientName(kind, args), to)}`
        : "Text"
    case "email.label":
      return `Label ${messages(args)}`
    case "email.archive":
      return `Archive ${messages(args)}`
    case "email.markRead":
      return `Mark ${messages(args)} ${args["read"] === false ? "unread" : "read"}`
    case "email.trash":
      return `Move ${messages(args)} to trash`
    case "email.untrash":
      return `Restore ${messages(args)} from trash`
    case "file.create":
      return `Create ${fileName(args)}`
    case "file.rename":
      return `Rename ${fileName(args)}`
    case "file.move":
      return `Move ${fileName(args)}`
    case "file.delete":
      return `Move ${fileName(args)} to trash`
    case "calendar.create":
    case "calendar.edit":
    case "calendar.delete":
    case "apple.event_create":
    case "apple.event_update":
    case "apple.reminder_create":
    case "apple.reminder_complete":
    case "reminder.create":
    case "things.add_todo":
    case "things.update_todo":
    case "things.schedule_todo":
    case "things.complete_todo":
    case "things.cancel_todo":
    case "things.add_project":
      return title || kindAction(kind)
    case "confirm.field":
      return ["Confirm", plain(args["documentTitle"] ?? ""), fieldName(args)]
        .filter((part) => part !== "")
        .join(" ")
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
 * The account a payload names: the address an email is sent from when it has one, else the
 * connector. None when it names neither.
 */
function accountField(kind: string, beside: Args): CardField[] {
  const { connector, from } = beside
  const value = mailAccountLabel(
    connector === undefined ? undefined : plain(connector),
    from === undefined ? undefined : plain(from)
  )
  const label =
    from === undefined && !NAMES_ACCOUNT.has(kind) ? "Account" : "From"
  return value === "" ? [] : [{ label, value }]
}

/** Who an email goes to: how eido counts their domains is shown with these. */
const RECIPIENTS = ["to", "cc", "bcc"]

/** How eido counts the domain of an address, when the payload says. */
const kindOf = (address: string, beside: Args): string | undefined => {
  const kind = recipientDomains(beside["recipientDomains"]).find(
    ({ domain }) => domain === domainOf(address)
  )?.kind
  return kind === undefined ? undefined : DOMAIN_LABELS[kind]
}

const withNote = (item: string, note: string | undefined) =>
  note === undefined ? item : `${item} · ${note}`

/** Whether it names the mail an email answers and its conversation, and nothing else. */
const isAnswer = (value: unknown): boolean =>
  isRecord(value) &&
  Object.keys(value).every((key) => Object.hasOwn(ANSWER_NOT_SHOWN, key))

/** What the gate says of a change that is not in its payload. */
export type Said = { party?: string; repliesMost?: RepliesMost }

/**
 * What an assistant hears of the replies to an email, and the conversation the email goes on with.
 * A choice this version cannot read is shown as it is written, since it is signed.
 */
function repliesFields(
  { replies, answers }: Args,
  { party = REMOTE, repliesMost }: Said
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
            value: isAnswer(answers)
              ? `An answer in one whose replies ${partyName(party)} hears`
              : plain(answers),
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
 * One row for the domains an email from Claude goes to that stand beside none of the addresses in
 * view, with how eido counts each. All of it stays in view, since the owner's answer becomes a
 * rule; what makes an email wait comes first.
 */
function domainFields(
  { args, beside }: Payload,
  shown: readonly string[]
): CardField[] {
  const beheld = new Set(
    shown
      .flatMap((key) => {
        const value = args[key]
        const all = Array.isArray(value) ? value.map(plain) : []
        return foldList(all)?.head ?? all
      })
      .map(domainOf)
  )
  const domains = recipientDomains(beside["recipientDomains"]).filter(
    ({ domain }) => !beheld.has(domain)
  )
  const said = [
    ...domains.filter(({ kind }) => kind !== "business"),
    ...domains.filter(({ kind }) => kind === "business"),
  ].map(({ domain, kind }) => `${domain}: ${DOMAIN_LABELS[kind]}`)
  return said.length === 0
    ? []
    : [
        {
          label: said.length === 1 ? "Domain" : "Domains",
          value: said.join(", "),
        },
      ]
}

/** What stands beside `args` that no other field says; what has no words here, under its own name. */
export function otherFields(kind: string, beside: Args): CardField[] {
  const { sensitivity, recipientDomains: domains } = beside
  const known = new Set(["connector", "from", "sensitivity"])
  if (beside["kind"] === kind) known.add("kind")
  if (recipientDomains(domains).length > 0) known.add("recipientDomains")
  // Each has a row of its own on the card of an email.
  if (kind === "email.send") known.add("replies").add("answers")
  return [
    ...(sensitivity === undefined
      ? []
      : [
          {
            label: "Marked",
            value:
              sensitivity === "sensitive" ? "Sensitive" : plain(sensitivity),
          },
        ]),
    ...Object.entries(beside)
      .filter(([key]) => !known.has(key))
      .map(([label, value]) => ({ label, value: plain(value) })),
  ]
}

/**
 * Clearing mail reads as one row per group: how many, and everything that happens to them. The
 * list's hash is left out, like a message's: the gate checks it, and it says nothing to the reader.
 */
function sortCard(
  kind: string,
  payload: string,
  beside: Args
): CardView | undefined {
  const intent = readSort(payload)
  if (intent === undefined) return undefined
  const { groups } = intent.args
  return {
    heading: describeKind(kind),
    title: clearWords(groups),
    fields: [
      ...accountField(kind, beside),
      ...groups.map((group) => ({
        label: group.name,
        value: `${emails(group.count)} · ${changeWords(group.change)}`,
      })),
      ...otherFields(kind, beside),
    ],
  }
}

/**
 * One field per part of a payload, but for the arguments in `drawn`, which stand elsewhere. `said`
 * is what the gate adds about the replies to an email.
 */
function fieldsOf(
  kind: string,
  { args, beside }: Payload,
  now: Date,
  drawn: readonly string[] = [],
  said: Said = {}
): CardField[] {
  const when = whenText(kind, args)
  // One line stands for the three.
  const inWhen = when === undefined ? [] : ["end", "allDay"]
  // The recipient's name is on its handle's row, so it has none of its own.
  const name = args["to"] === undefined ? undefined : recipientName(kind, args)
  const inTo = name === undefined ? [] : ["name"]
  const inConversation =
    kind === "messages.send" && saysNoMore(args) ? ["conversation"] : []
  const keys = Object.keys(args).filter(
    (key) =>
      !Object.hasOwn(NOT_SHOWN, key) &&
      ![...inWhen, ...inTo, ...inConversation, ...drawn].includes(key)
  )
  keys.sort((a, b) => {
    const ia = ORDER.indexOf(a)
    const ib = ORDER.indexOf(b)
    return (ia === -1 ? ORDER.length : ia) - (ib === -1 ? ORDER.length : ib)
  })
  const id = args["id"]
  const todoId = isThings(kind) && typeof id === "string" ? id : undefined
  const field = (key: string): CardField => {
    if (key === "start" && when !== undefined)
      return { label: "When", value: when }
    const value = args[key]
    const source = Object.hasOwn(SOURCES, key) ? SOURCES[key] : undefined
    const remark = remarkOn(kind, key, value, now)
    const files = key === "attachments" ? filesOf(value) : undefined
    if (files !== undefined)
      return {
        label: "Files",
        value: files.map(({ name }) => name).join(", "),
        files,
      }
    const items =
      LISTS.has(key) && Array.isArray(value) && value.length > 0
        ? value.map(labelsText)
        : undefined
    const notes = RECIPIENTS.includes(key)
      ? items?.map((address) => kindOf(address, beside))
      : undefined
    return {
      label: labelFor(kind, key),
      value:
        items
          ?.map((item, index) => withNote(item, notes?.[index]))
          .join(", ") ?? fieldText(kind, key, args),
      ...(items === undefined ? {} : { items }),
      ...(notes?.some((note) => note !== undefined) ? { notes } : {}),
      ...(BLOCK_FIELDS.has(key) ? { block: true } : {}),
      ...(source ? { source } : {}),
      ...(key === "id" && todoId !== undefined ? { todo: true } : {}),
      ...(remark === undefined ? {} : { remark }),
      ...(key === "to" && name !== undefined ? { name } : {}),
    }
  }
  const recipients = keys.filter((key) => RECIPIENTS.includes(key))
  return [
    ...recipients.map(field),
    ...domainFields({ args, beside }, recipients),
    ...accountField(kind, beside),
    ...keys.filter((key) => !RECIPIENTS.includes(key)).map(field),
    ...otherFields(kind, beside),
    ...(kind === "email.send" ? repliesFields(beside, said) : []),
  ]
}

/** What a view with a form of its own, such as a reply, still has to list: all but `drawn`. */
export function restOfFields(
  kind: string,
  payload: string,
  drawn: readonly string[]
): CardField[] {
  const parsed = parsePayload(payload)
  return parsed === undefined ? [] : fieldsOf(kind, parsed, new Date(), drawn)
}

/** An event the gate describes beside a payload, in the words and the order a new one is shown in. */
export const eventFields = (event: GateApprovalAboutEvent): CardField[] =>
  fieldsOf(
    "calendar.create",
    { args: { ...event }, beside: {} },
    new Date()
  ).map((field) =>
    field.label === LABELS["guests"] ? { ...field, label: "Guests" } : field
  )

/** A moment in the device's zone, with the zone named. */
export const momentText = (iso: string): string => timeText("", "at", iso, {})

/** "Gmail": the account a payload is carried out by; null when it names none. */
export const accountIn = (kind: string, payload: string): string | null =>
  accountField(kind, parsePayload(payload)?.beside ?? {})[0]?.value ?? null

/**
 * The card as a pure function of the stored payload text: a fixed title per kind and one labelled
 * field per part of the payload, the ones beside `args` included. Nothing is interpreted as markup
 * and nothing is left out but `NOT_SHOWN` and what another row says already, so what is shown is
 * what is signed. A kind or a field this version does not know is shown under the name the payload
 * gives it. `said` is what the gate adds about the replies to an email.
 * Returns undefined when the payload cannot be read, so the card cannot be approved.
 */
export function buildCard(
  kind: string,
  payload: string,
  now: Date = new Date(),
  said: Said = {}
): CardView | undefined {
  const parsed = parsePayload(payload)
  if (parsed === undefined) return undefined
  if (kind === "email.sort") return sortCard(kind, payload, parsed.beside)
  const { args } = parsed
  const id = args["id"]
  const todoId = isThings(kind) && typeof id === "string" ? id : undefined
  return {
    heading: describeKind(kind),
    title: titleFor(kind, args),
    ...(kind === "confirm.field"
      ? { short: `Confirm ${fieldName(args)}` }
      : {}),
    ...(todoId === undefined ? {} : { todoId }),
    fields: fieldsOf(kind, parsed, now, [], said),
  }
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
export const SWIPE_LABEL_PX = 40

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

export type ConfirmFieldCardData = ConfirmFieldIntent["args"]

/** The value to confirm, or undefined when the payload is not one this version can read whole. */
export function parseConfirmField(
  payload: string
): ConfirmFieldCardData | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return undefined
  }
  const intent = validateIntent(parsed)
  return intent.ok && intent.value.kind === "confirm.field"
    ? intent.value.args
    : undefined
}
