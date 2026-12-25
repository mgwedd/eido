import type { DatabaseSync } from "node:sqlite"
import type { GateApprovalAbout, Intent } from "@eido/schemas"
import {
  HOLD_WORDS,
  lookalikes,
  NEW_DOMAIN_NOTE,
  WARNS,
} from "../assistant/email-rules"
import type { EmailHold, EmailVerdict } from "../assistant/email-rules"
import { eventBehind } from "../bridge/calendar"
import type { CalendarIntent, CalendarTracker } from "../bridge/calendar"
import { getPinnedManifest } from "../connectors"
import { stepRules } from "../decisions/step-rules"
import { judgedIntent } from "../intents"
import type { MailSummary } from "../mail-summary"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { AppleReads } from "../apple/apple-adapter"
import type { Policy } from "../policy"

// What an approval says beside its payload (GateApprovalAbout): the event, email or reminder that
// an id names, and the gate's own sentences. It is read when the approval is prepared and is never
// part of what is signed.

export const ABOUT_VERSION = 1

/** How long preparing an approval waits for a mailbox or for Reminders. */
export const ABOUT_WAIT_MS = 6_000

/** What can be read about a change; each is undefined where this gate has no such source. */
export type AboutSources = {
  calendar?: CalendarTracker
  /** Each mailbox by its connector. */
  mail?: Partial<
    Record<
      string,
      (messageIds: readonly string[]) => Promise<Map<string, MailSummary>>
    >
  >
  reminders?: Pick<AppleReads, "listReminderLists" | "listReminders">
}

type About = Omit<GateApprovalAbout, "version">
type Note = NonNullable<About["notes"]>[number]

const note = (text: string, warns = false): Note => ({ text, warns })

/** Rejects when `work` takes longer than an approval waits. */
async function within<T>(work: Promise<T>, waitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("too slow")), waitMs)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

const missing = (text: string, waits: boolean): About => ({
  missing: { text, waits },
})

const lower = (address: string) => address.toLowerCase()

/** Those of `people` that are not among `others`. */
function notAmong(people: readonly string[], others: readonly string[]) {
  const known = new Set(others.map(lower))
  return people.filter((address) => !known.has(lower(address)))
}

/** Which event a change is about, and what its guests are sent. */
function eventAbout(
  intent: CalendarIntent,
  tracker: CalendarTracker | undefined,
  now: string
): About {
  let event: ReturnType<typeof eventBehind>
  try {
    if (tracker === undefined) throw new Error("no calendar record")
    event = eventBehind(intent, tracker, now)
  } catch {
    return missing("eido can't read this event right now.", true)
  }
  if (event === undefined)
    return missing(
      "eido no longer has this event, so it can't say which one it is and can't change it.",
      true
    )
  const { now: before, sent, cancelled } = event
  if (before === undefined)
    // The payload says all of a new event but the title its guests get.
    return sent === undefined || sent.guests.length === 0
      ? {}
      : { event: { sent } }
  if (sent === undefined) {
    const notes = [
      ...(cancelled
        ? [
            note(
              "This event is already cancelled. This cancels it again.",
              true
            ),
          ]
        : []),
      ...(before.guests.length === 0
        ? []
        : [note("Each guest gets an email that it is cancelled.")]),
    ]
    return {
      event: { now: before },
      ...(notes.length === 0 ? {} : { notes }),
    }
  }
  // Nobody is a guest of a cancelled event, so everyone on it is asked anew.
  const guests = cancelled ? [] : before.guests
  const joins = notAmong(sent.guests, guests)
  const leaves = notAmong(guests, sent.guests)
  const notes = [
    ...(cancelled
      ? [note("This event was cancelled. This change puts it back on.", true)]
      : []),
    ...(sent.guests.length === 0
      ? []
      : [
          note(
            "Each guest gets the whole event by email: its title, place, notes and time."
          ),
        ]),
    ...(leaves.length === 0
      ? []
      : [note("Who is taken off the event gets no email about it.")]),
  ]
  return {
    event: {
      now: before,
      sent,
      ...(joins.length === 0 ? {} : { joins }),
      ...(leaves.length === 0 ? {} : { leaves }),
    },
    ...(notes.length === 0 ? {} : { notes }),
  }
}

type MailIntent = Extract<Intent, { kind: "email.trash" | "email.untrash" }>

/** Which emails a change names by id. */
async function emailsAbout(
  intent: MailIntent,
  mail: AboutSources["mail"],
  waitMs: number
): Promise<About> {
  const ids = [...new Set(intent.args.messageIds)]
  // Nobody can tell from an id what would go. Taking an email back out of the trash loses nothing.
  const waits = intent.kind === "email.trash"
  const one = ids.length === 1
  const read = mail?.[intent.connector ?? ""]
  let found: Map<string, MailSummary>
  try {
    if (read === undefined) throw new Error("no mailbox")
    found = await within(read(ids), waitMs)
  } catch {
    return missing(
      one
        ? "eido can't read this email right now, so it can't say which one it is."
        : "eido can't read these emails right now, so it can't say which ones they are.",
      waits
    )
  }
  const emails = ids.flatMap((id) => {
    const summary = found.get(id)
    return summary === undefined ? [] : [{ id, ...summary }]
  })
  const lost = ids.length - emails.length
  return {
    ...(emails.length === 0 ? {} : { emails }),
    ...(lost === 0
      ? {}
      : missing(
          one
            ? "eido can't find this email, so it can't say which one it is."
            : `eido can't find ${String(lost)} of these ${String(ids.length)} emails, so it can't say what they are.`,
          waits
        )),
  }
}

/** The reminder with this id among those that are still open. */
async function openReminder(
  reads: NonNullable<AboutSources["reminders"]>,
  id: string,
  now: string
): Promise<About["reminder"]> {
  const { calendars: lists } = await reads.listReminderLists()
  for (const list of lists) {
    const { reminders } = await reads.listReminders(list.id, now)
    const found = reminders.find((reminder) => reminder.id === id)
    if (found !== undefined)
      return {
        title: found.title,
        list: list.title.slice(0, 1000),
        ...(found.due === null ? {} : { due: found.due }),
      }
  }
  return undefined
}

async function reminderAbout(
  id: string,
  reads: AboutSources["reminders"],
  now: string,
  waitMs: number
): Promise<About> {
  try {
    if (reads === undefined) throw new Error("no Reminders")
    const reminder = await within(openReminder(reads, id, now), waitMs)
    return reminder === undefined
      ? missing(
          "eido can't find this reminder, so it can't say which one it is.",
          false
        )
      : { reminder }
  } catch {
    return missing(
      "eido can't read Reminders right now, so it can't say which one this is.",
      false
    )
  }
}

/** Reasons to wait that are about the owner's rules and say nothing of the email itself. */
const RULE_HOLDS: ReadonlySet<EmailHold> = new Set([
  "asks",
  "listed_ask",
  "daily_limit",
])

/** Everyone a change reaches who may be new to the owner. */
function reached(intent: Intent, about: About): readonly string[] {
  switch (intent.kind) {
    case "email.send":
      return [
        ...intent.args.to,
        ...(intent.args.cc ?? []),
        ...(intent.args.bcc ?? []),
      ]
    case "email.forward":
      return intent.args.to
    case "calendar.create":
      return intent.args.guests ?? []
    case "calendar.edit":
      return about.event?.joins ?? []
    default:
      return []
  }
}

/** The gate's own sentences on who a change reaches and, for an assistant's email, why it waits. */
function judgedNotes(
  db: DatabaseSync,
  addresses: readonly string[],
  newDomain: boolean,
  verdict: EmailVerdict | undefined
): Note[] {
  const alike =
    addresses.length === 0
      ? []
      : lookalikes(db, stepRules(db).layers, addresses)
  const hold = verdict?.go === false ? verdict.hold : undefined
  return [
    ...alike
      .slice(0, 5)
      .map(({ domain, like }) =>
        note(
          `${domain} looks like ${like}, which you know, but it is another address.`,
          true
        )
      ),
    ...(hold === undefined ||
    RULE_HOLDS.has(hold) ||
    (hold === "lookalike" && alike.length > 0)
      ? []
      : [note(HOLD_WORDS[hold], WARNS.includes(hold))]),
    ...(newDomain ? [note(NEW_DOMAIN_NOTE)] : []),
  ]
}

/** What one change is about, apart from the gate's judgement of it. */
function subjectOf(
  db: DatabaseSync,
  intent: Intent,
  sources: AboutSources,
  now: string,
  waitMs: number
): About | Promise<About> {
  // What the owner turned off is not read, whoever asks.
  const isOn = (connector: string | undefined) =>
    connector !== undefined && getPinnedManifest(db, connector) !== undefined
  switch (intent.kind) {
    case "calendar.create":
    case "calendar.edit":
    case "calendar.delete":
      return eventAbout(intent, sources.calendar, now)
    case "email.trash":
    case "email.untrash":
      return emailsAbout(
        intent,
        isOn(intent.connector) ? sources.mail : undefined,
        waitMs
      )
    case "apple.reminder_complete":
      return reminderAbout(
        intent.args.id,
        isOn(APPLE_CONNECTOR) ? sources.reminders : undefined,
        now,
        waitMs
      )
    default:
      return {}
  }
}

/** What the owner needs to know of a stored intent; undefined when its payload says it all. */
export async function aboutApproval(
  { db, policy }: { db: DatabaseSync; policy: Policy },
  sources: AboutSources,
  intentId: string,
  { now = new Date(), waitMs = ABOUT_WAIT_MS } = {}
): Promise<GateApprovalAbout | undefined> {
  const judged = judgedIntent(db, policy, intentId)
  if (judged === undefined) return undefined
  const { intent, newDomain, verdict } = judged
  const about = await subjectOf(db, intent, sources, now.toISOString(), waitMs)
  const notes = [
    ...judgedNotes(db, reached(intent, about), newDomain, verdict),
    ...(about.notes ?? []),
  ]
  const whole: About = { ...about, ...(notes.length === 0 ? {} : { notes }) }
  return Object.keys(whole).length === 0
    ? undefined
    : { version: ABOUT_VERSION, ...whole }
}
