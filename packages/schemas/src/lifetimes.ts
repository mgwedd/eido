import type { GateLapseReason, Intent } from "./generated/types"

// How long a proposed change may wait before it lapses (docs/gate-executor.md). A proposal answers a moment: a
// reply written on Monday may be wrong by Thursday, and a change to a meeting means nothing once
// the meeting has begun. The gate enforces this table; every screen that names a lapse reads the
// same words.

export type Lifetime = {
  /** Days it may wait. For a change to an event, only while eido cannot say when the event begins. */
  days: number
  /** It lapses when the event it is about begins, and after so many days however far off that is. */
  event?: { most: number }
  /** It lapses when anyone has written in the conversation since it was proposed. */
  conversation?: true
}

const conversation: Lifetime = { days: 2, conversation: true }
const event: Lifetime = { days: 14, event: { most: 28 } }
const mail: Lifetime = { days: 7 }
/** A list of what is in the inbox now: more has come in by the day after tomorrow. */
const inbox: Lifetime = { days: 2 }
const todo: Lifetime = { days: 14 }
const file: Lifetime = { days: 14 }

/** Every kind of change eido can make. A new kind does not compile until it is listed. */
export const KIND_LIFETIME: Readonly<Record<Intent["kind"], Lifetime>> = {
  "email.reply": conversation,
  "messages.send": conversation,
  "email.send": mail,
  "email.forward": mail,
  "email.draft": mail,
  "email.label": mail,
  "email.archive": mail,
  "email.markRead": mail,
  "email.trash": mail,
  "email.untrash": mail,
  "email.sort": inbox,
  "calendar.create": event,
  "calendar.edit": event,
  "calendar.delete": event,
  "apple.event_create": event,
  "apple.event_update": event,
  "apple.reminder_create": todo,
  "apple.reminder_complete": todo,
  "reminder.create": todo,
  "things.add_todo": todo,
  "things.update_todo": todo,
  "things.schedule_todo": todo,
  "things.complete_todo": todo,
  "things.cancel_todo": todo,
  "things.add_project": todo,
  "file.create": file,
  "file.rename": file,
  "file.move": file,
  "file.delete": file,
  // Nothing runs: it asks the owner about a field, and the document says the same next week.
  "confirm.field": { days: 30 },
}

/** Why a proposal lapsed: the reason on its last history row, and what a screen says. */
export const LAPSE_REASONS = {
  lapsed_waited: "It waited too long",
  lapsed_event_began: "The event has begun",
  lapsed_moved_on: "The conversation moved on",
  lapsed_approval_old: "It could not run within a day of your approval",
  lapsed_replaced: "Its routine made a newer one",
  lapsed_routine_changed: "You changed or deleted its routine",
} as const satisfies Record<GateLapseReason, string>

export function isLapseReason(reason: unknown): reason is GateLapseReason {
  return typeof reason === "string" && Object.hasOwn(LAPSE_REASONS, reason)
}

const FINAL: readonly GateLapseReason[] = [
  "lapsed_event_began",
  "lapsed_replaced",
  "lapsed_routine_changed",
]

/** Whether one that lapsed for this reason has no use any more, so it is not put up again. */
export const isFinalLapse = (reason: GateLapseReason): boolean =>
  FINAL.includes(reason)

const DAY_MS = 86_400_000

/**
 * How long an approval counts for a change that could not run. A yes from last week is not a yes to
 * sending it now, so after this it takes a new one.
 */
export const APPROVAL_LASTS_MS = DAY_MS

/** When the event of a change begins, as the change itself says it. */
function startOf(intent: Intent): string | undefined {
  return "start" in intent.args ? intent.args.start : undefined
}

/**
 * When a proposal lapses on its own, and why. `eventStart` is when the event it changes begins as
 * it stands now, where that is known: the earlier of that and the new time counts. An event that
 * had begun before the change was proposed cannot begin again, so the days count instead.
 */
export function lapseOf(
  intent: Intent,
  createdAt: number,
  eventStart?: string
): { at: number; reason: GateLapseReason } {
  const lifetime = KIND_LIFETIME[intent.kind]
  const starts =
    lifetime.event !== undefined
      ? [startOf(intent), eventStart].flatMap((text) => {
          const at = text === undefined ? NaN : Date.parse(text)
          return at > createdAt ? [at] : []
        })
      : []
  const most = createdAt + (lifetime.event?.most ?? 0) * DAY_MS
  return starts.length === 0
    ? { at: createdAt + lifetime.days * DAY_MS, reason: "lapsed_waited" }
    : Math.min(...starts) <= most
      ? { at: Math.min(...starts), reason: "lapsed_event_began" }
      : { at: most, reason: "lapsed_waited" }
}
