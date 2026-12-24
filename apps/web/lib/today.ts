import type { GatePendingIntentList, Intent } from "@eido/schemas"
import { formatWaiting } from "@/lib/relative-time"
import { settledNote, type ThingsTodos } from "@/lib/queue/todos"

export type PendingIntent = GatePendingIntentList["intents"][number]

/** The Needs you card shows at most this many intents. */
const NEEDS_YOU_LIMIT = 5

type KindLabel = { source: string; action: string }

// Every kind in the schemas: a new one without a label here does not typecheck.
const KIND_LABELS = {
  "email.draft": { source: "Email", action: "Save draft" },
  "email.label": { source: "Email", action: "Label" },
  "email.archive": { source: "Email", action: "Archive" },
  "email.markRead": { source: "Email", action: "Mark read" },
  "email.sort": { source: "Email", action: "Clear mail" },
  "email.send": { source: "Email", action: "Send" },
  "email.reply": { source: "Email", action: "Reply" },
  "email.forward": { source: "Email", action: "Forward" },
  "email.trash": { source: "Email", action: "Move to trash" },
  "email.untrash": { source: "Email", action: "Restore from trash" },
  "calendar.create": { source: "Calendar", action: "Send invitation" },
  "calendar.edit": { source: "Calendar", action: "Change event" },
  "calendar.delete": { source: "Calendar", action: "Cancel event" },
  "reminder.create": { source: "Reminders", action: "Create reminder" },
  "apple.event_create": { source: "Apple Calendar", action: "Create event" },
  "apple.event_update": { source: "Apple Calendar", action: "Change event" },
  "apple.reminder_create": {
    source: "Apple Reminders",
    action: "Create reminder",
  },
  "apple.reminder_complete": {
    source: "Apple Reminders",
    action: "Complete reminder",
  },
  "things.add_todo": { source: "Things", action: "Add a to-do" },
  "things.update_todo": { source: "Things", action: "Change a to-do" },
  "things.schedule_todo": { source: "Things", action: "Schedule a to-do" },
  "things.complete_todo": { source: "Things", action: "Complete a to-do" },
  "things.cancel_todo": { source: "Things", action: "Cancel a to-do" },
  "things.add_project": { source: "Things", action: "Add a project" },
  "file.create": { source: "Files", action: "Create file" },
  "file.rename": { source: "Files", action: "Rename file" },
  "file.move": { source: "Files", action: "Move file" },
  "file.delete": { source: "Files", action: "Move file to trash" },
  "messages.send": { source: "Messages", action: "Send message" },
  "confirm.field": { source: "Extraction", action: "Confirm field" },
} as const satisfies Record<Intent["kind"], KindLabel>

const LABELS: Readonly<Record<string, KindLabel>> = KIND_LABELS

/** "Complete a to-do": what the kind does, without its source; an unknown kind as it was sent. */
export function kindAction(kind: string): string {
  return LABELS[kind]?.action ?? kind
}

/** "Email · Send", from the kind alone; an unknown kind is shown as the gate sent it. */
export function describeKind(kind: string): string {
  const label = LABELS[kind]
  return label ? `${label.source} · ${label.action}` : kind
}

/** Oldest first, capped at the card's limit. */
export function selectNeedsYou(
  intents: readonly PendingIntent[]
): PendingIntent[] {
  return [...intents]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(0, NEEDS_YOU_LIMIT)
}

/**
 * One line that says what waits and one that says the rest, for every list of proposals: the
 * gate's title, else the name Things has for the to-do, else the action alone.
 */
export function pendingLabel(
  intent: PendingIntent,
  now: Date,
  todos: ThingsTodos
): { title: string; detail: string } {
  const todo =
    intent.thingsTodoId === undefined
      ? undefined
      : todos.get(intent.thingsTodoId)
  const action = describeKind(intent.kind)
  const title = intent.title ?? (todo?.title || action)
  return {
    title,
    detail: [
      intent.subtitle ?? (title === action ? undefined : action),
      settledNote(todo),
      // A card's own second line replaces the wait, as the gate wrote it for the row.
      intent.subtitle === undefined
        ? formatWaiting(intent.createdAt, now)
        : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(" · "),
  }
}

/** "Sunday, October 18" for the calendar date `now` has on this device. */
export function formatToday(now: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(now)
}

/** "2 items need you", "1 item needs you" or "Nothing needs you". */
export function needsYouSummary(count: number): string {
  if (count === 0) return "Nothing needs you"
  return count === 1 ? "1 item needs you" : `${count} items need you`
}
