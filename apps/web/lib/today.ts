import type { GatePendingIntentList, Intent } from "@eido/schemas"
import { displayName } from "@/lib/connectors"
import { formatWaiting } from "@/lib/relative-time"
import { fromRoutine } from "@/lib/queue/routine"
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

/** "Gmail": the mail service an inbox clearing is for, since one can wait for each. */
const mailOf = ({ connector }: PendingIntent): string | undefined =>
  connector === undefined ? undefined : displayName(connector)

/** Kinds whose title says what is done, not only to what: "Rename a.pdf". */
const SAYS_ACTION = /^(?:email|file|messages|confirm)\./

const GOES_TO =
  /^((?:Email|Draft|Reply|Forward|Text) to )(.+?)( and \d+ more)?$/
const NAMED = /^"?([^<>@"]*[^<>@"\s])"?\s*<([^<>\s]+@[^<>\s]+)>$/
const ADDRESS = /^([^<>@\s]+)(@[^<>@\s]+)$/

/**
 * "Email to dana", and "@yard.example.invalid" for the line under it, so that an address does not
 * take three lines of a phone. Nothing is dropped, and anything but one plain address stays whole:
 * a name with an address in it could be anybody's.
 */
function shortTo(
  kind: string,
  title: string
): { title: string; rest?: string } {
  const [, verb = "", who = "", more = ""] =
    (/^(?:email|messages)\./.test(kind) && GOES_TO.exec(title)) || []
  const [, name, rest] = NAMED.exec(who) ?? ADDRESS.exec(who) ?? []
  return name === undefined || rest === undefined
    ? { title }
    : { title: `${verb}${name}${more}`, rest }
}

/**
 * What a proposal is called in every list of them: the gate's title, else the name Things has for
 * the to-do, else `read`, what its payload calls it once it was opened, else the action alone.
 * `address` is what the title leaves of an address, and `about` all else that it does not say, with
 * the kind of change in the words of `says`.
 */
export function pendingWords(
  intent: PendingIntent,
  todos: ThingsTodos,
  read?: string,
  says: (kind: string) => string = describeKind
): { title: string; address?: string; about: string[] } {
  const todo =
    intent.thingsTodoId === undefined
      ? undefined
      : todos.get(intent.thingsTodoId)
  const action = describeKind(intent.kind)
  const { title, rest } = shortTo(
    intent.kind,
    intent.title ?? (todo?.title || (read ?? action))
  )
  return {
    title,
    ...(rest === undefined ? {} : { address: rest }),
    about: [
      intent.subtitle ??
        (title === action || SAYS_ACTION.test(intent.kind)
          ? undefined
          : says(intent.kind)),
      mailOf(intent),
      settledNote(todo),
    ].filter((part) => part !== undefined),
  }
}

/** One line that says what waits and one that says the rest, with how long it has waited. */
export function pendingLabel(
  intent: PendingIntent,
  now: Date,
  todos: ThingsTodos
): { title: string; detail: string } {
  const { title, address, about } = pendingWords(intent, todos)
  return {
    title,
    detail: [
      ...(address === undefined ? [] : [address]),
      ...about,
      ...(intent.routine === undefined ? [] : [fromRoutine(intent.routine)]),
      // A card's own second line replaces the wait, as the gate wrote it for the row.
      ...(intent.subtitle === undefined
        ? [formatWaiting(intent.createdAt, now)]
        : []),
    ].join(" · "),
  }
}

/** "2 items need you", "1 item needs you" or "Nothing needs you". */
export function needsYouSummary(count: number): string {
  if (count === 0) return "Nothing needs you"
  return count === 1 ? "1 item needs you" : `${count} items need you`
}
