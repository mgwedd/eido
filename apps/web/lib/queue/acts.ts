// What approving does, in the words on the button, the line and the row it leaves behind.
import type { GateIntentRoutine, Intent } from "@eido/schemas"
import { dayTimeWithin } from "@/lib/activity"
import type { Asker } from "@/lib/activity-steps"
import { displayName, mailAccountLabel } from "@/lib/connectors"
import { readSort } from "@/lib/inbox/approval"
import { clearVerb } from "@/lib/inbox/words"
import { firstOf, parsePayload } from "@/lib/queue/card"
import { fromRoutine } from "@/lib/queue/routine"

export type Act = {
  /** On the button. */
  verb: string
  /** Where the line goes. */
  to: string
  /** The row's line once it is done, before the time: its title says to whom. */
  done: string
  /** It leaves for somebody else, so turning it down means nothing was sent. */
  sends: boolean
}

type Args = Readonly<Record<string, unknown>>
type ActOf = (
  args: Args,
  account: string,
  payload: string
) => Omit<Act, "sends">

const mailbox =
  (verb: string, done: string): ActOf =>
  (_args, account) => ({ verb, to: account || "Your mailbox", done })

/** The one address, or how many people in all: the list under the line names each. */
function everyone(...lists: readonly unknown[]): string {
  const all = new Set(lists.flat().filter((one) => one !== undefined))
  return all.size > 1 ? `${String(all.size)} people` : firstOf([...all])
}

const people =
  (verb: string, done: string): ActOf =>
  (args) => ({
    verb,
    to: everyone(args["to"], args["cc"], args["bcc"]),
    done,
  })
const place =
  (verb: string, to: string, done: string): ActOf =>
  () => ({ verb, to, done })
const folder =
  (verb: string, done: (args: Args) => string): ActOf =>
  (args) => ({
    verb,
    to: typeof args["root"] === "string" ? args["root"] : "Your folder",
    done: done(args),
  })

const text = (value: unknown): string =>
  typeof value === "string" ? value : ""

const invites = (args: Args): string => firstOf(args["guests"])

const THINGS = "Things"
const REMINDERS = "Reminders"
const CALENDAR = "Your calendar"

// Every kind in the schemas: a new one without its words here does not typecheck.
const ACTS = {
  "email.send": people("Send", "Sent"),
  "email.reply": people("Send", "Sent"),
  "email.forward": people("Forward", "Forwarded"),
  "email.draft": place("Save draft", "Drafts", "Saved in Drafts"),
  "email.label": mailbox("Label", "Labelled"),
  "email.archive": mailbox("Archive", "Archived"),
  "email.markRead": (args, account, payload) =>
    (args["read"] === false
      ? mailbox("Mark unread", "Marked unread")
      : mailbox("Mark read", "Marked read"))(args, account, payload),
  "email.sort": (args, account, payload) => {
    const verb = clearVerb(readSort(payload)?.args.groups ?? [])
    const done = verb === "Clear" ? "Cleared" : "Updated"
    return mailbox(verb, done)(args, account, payload)
  },
  "email.trash": mailbox("Move to trash", "Moved to trash"),
  "email.untrash": mailbox("Restore", "Restored"),
  "messages.send": (args) => {
    // The number stands in the title, which this never replaces.
    const to = text(args["name"]) || firstOf(args["to"])
    return { verb: "Send", to, done: "Sent" }
  },
  "calendar.create": (args) =>
    invites(args) === ""
      ? { verb: "Add", to: CALENDAR, done: "Added" }
      : {
          verb: "Add and invite",
          to: everyone(args["guests"]),
          done: `Invited ${invites(args)}`,
        },
  "calendar.edit": (args) => ({
    verb: "Change event",
    to: everyone(args["guests"]) || CALENDAR,
    done: "Changed",
  }),
  "calendar.delete": place("Cancel event", CALENDAR, "Cancelled"),
  "reminder.create": place("Add reminder", REMINDERS, "Added"),
  "apple.event_create": place("Add event", "Apple Calendar", "Added"),
  "apple.event_update": place("Change event", "Apple Calendar", "Changed"),
  "apple.reminder_create": place("Add reminder", REMINDERS, "Added"),
  "apple.reminder_complete": place("Complete", REMINDERS, "Completed"),
  "things.add_todo": place("Add to-do", THINGS, "Added"),
  "things.add_project": place("Add project", THINGS, "Added"),
  "things.update_todo": place("Change to-do", THINGS, "Changed"),
  "things.schedule_todo": place("Schedule", THINGS, "Scheduled"),
  "things.complete_todo": place("Complete", THINGS, "Completed"),
  "things.cancel_todo": place("Cancel to-do", THINGS, "Cancelled"),
  "file.create": folder("Create file", () => "Created"),
  "file.rename": folder(
    "Rename",
    (args) => `Renamed to ${text(args["newName"])}`
  ),
  "file.move": folder("Move", (args) => `Moved to ${text(args["toPath"])}`),
  "file.delete": folder("Move to trash", () => "Moved to trash"),
  "confirm.field": place("Confirm", "Your records", "Confirmed"),
} as const satisfies Record<Intent["kind"], ActOf>

const BY_KIND: ReadonlyMap<string, ActOf> = new Map(Object.entries(ACTS))

const SENDS: ReadonlySet<string> = new Set<Intent["kind"]>([
  "email.send",
  "email.reply",
  "email.forward",
  "messages.send",
  "calendar.create",
  "calendar.edit",
  "calendar.delete",
])

const LOADS_MORE: ReadonlySet<string> = new Set<Intent["kind"]>(["email.sort"])

/** Whether an approval has more to read from the gate than its payload before it can be given. */
export const loadsMore = (kind: string): boolean => LOADS_MORE.has(kind)

/** Read only from the signed payload. A kind this version does not know keeps the name it came with. */
export function actOf(kind: string, payload: string): Act {
  const { args, beside } = parsePayload(payload) ?? { args: {}, beside: {} }
  const connector = text(beside["connector"])
  const known = BY_KIND.get(kind)
  if (known === undefined)
    return {
      verb: "Approve",
      to: connector === "" ? kind : displayName(connector),
      done: "Done",
      sends: false,
    }
  return {
    ...known(
      args,
      mailAccountLabel(connector || undefined, undefined),
      payload
    ),
    sends: SENDS.has(kind),
  }
}

/** Why each kind asks, when the gate gives no reason of its own. It stands beside the action. */
const REASONS: ReadonlyMap<string, string> = new Map<Intent["kind"], string>([
  ["email.send", "It goes to another person."],
  ["email.reply", "It goes to another person."],
  ["email.forward", "It goes to another person."],
  ["messages.send", "It goes to another person."],
  ["calendar.create", "It sends an invitation."],
  [
    "calendar.edit",
    "Guests may be told. A guest who is added gets the whole event: title, place, notes and time.",
  ],
  ["calendar.delete", "Guests may be told that it is cancelled."],
  ["email.draft", "It changes your mailbox."],
  ["email.label", "It changes your mailbox."],
  ["email.archive", "It changes your mailbox."],
  ["email.markRead", "It changes your mailbox."],
  ["email.sort", "It changes many emails at once."],
  ["email.trash", "It changes your mailbox."],
  ["email.untrash", "It changes your mailbox."],
  ["file.create", "It changes your files."],
  ["file.rename", "It changes your files."],
  ["file.move", "It changes your files."],
  ["file.delete", "It changes your files."],
  ["confirm.field", "eido is not sure it read this right."],
])

export const waitsBecause = (kind: string): string =>
  REASONS.get(kind) ?? "You approve this kind of change yourself."

type Proposed = {
  origin: "reactive" | "proactive" | "task"
  rationaleFrom?: "gate"
  routine?: GateIntentRoutine
}

/** Who asked, from what the gate says about the proposal. */
export function askerOf({ origin, rationaleFrom, routine }: Proposed): Asker {
  if (routine !== undefined) return "your routine"
  if (rationaleFrom === "gate") return "Claude"
  return origin === "reactive" ? "you" : "eido"
}

const ASKED: Readonly<Record<Asker, string>> = {
  Claude: "Claude asked",
  you: "You asked",
  eido: "eido suggests it",
  "your routine": "Your routine asked",
}

export const whoAsked = (proposal: Proposed): string => ASKED[askerOf(proposal)]

/**
 * "Claude asked", for a row, or "Claude asked, yesterday, 9:12 AM" for one from before today. A
 * routine is named, since the row is all there is of it.
 */
export const askedBriefly = (
  proposal: Proposed & { createdAt: string },
  now: Date
): string => {
  const who =
    proposal.routine === undefined
      ? whoAsked(proposal)
      : fromRoutine(proposal.routine)
  const at = dayTimeWithin(proposal.createdAt, now)
  return at.startsWith("today, ") ? who : `${who}, ${at}`
}

/** "Claude asked, 9:12 AM", or "Claude asked, yesterday, 9:12 AM" for one from before today. */
export const askedText = (
  proposal: Proposed & { createdAt: string },
  now: Date
): string =>
  `${whoAsked(proposal)}, ${dayTimeWithin(proposal.createdAt, now).replace(/^today, /, "")}`
