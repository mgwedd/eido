import { LAPSE_REASONS, isLapseReason, validateIntent } from "@eido/schemas"
import type { GateAuditActor } from "@eido/schemas"
import { AGAIN_REASON, CLOSED_REASON, RENEWED } from "./intents"
import {
  RESOLVED_HAPPENED,
  RESOLVED_NOT_HAPPENED,
  SETTLED_REASONS,
  isSettledReason,
} from "./settled-reasons"
import { RESTORED_REASON } from "./control-db"

const CONNECTOR_NAMES: Readonly<Record<string, string>> = {
  gmail: "Gmail",
  "proton-mail": "Proton Mail",
  "proton-calendar": "Proton Calendar",
}

function messages(count: number): string {
  return count === 1 ? "1 message" : `${count} messages`
}

/** A count of messages in the recorded result of a finished `email.sort`. */
function countIn(
  resultJson: string | undefined,
  name: "done" | "partly"
): number | undefined {
  let result: unknown
  try {
    result = JSON.parse(resultJson ?? "null")
  } catch {
    return undefined
  }
  const count: unknown =
    typeof result === "object" && result !== null
      ? Object.entries(result).find(([key]) => key === name)?.[1]
      : undefined
  return typeof count === "number" ? count : undefined
}

const emails = (count: number): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "email" : "emails"}`

function inConnector(connector: string | undefined): string {
  const name = connector === undefined ? undefined : CONNECTOR_NAMES[connector]
  return name === undefined ? "" : ` in ${name}`
}

function fromConnector(connector: string | undefined): string {
  const name = connector === undefined ? undefined : CONNECTOR_NAMES[connector]
  return name === undefined ? "" : ` from ${name}`
}

/**
 * A short sentence for an executed change on My day and in What eido did (#696), built from the stored
 * intent's kind, counts and pinned connector. It never carries message bodies, subjects, names,
 * file names or any model text. `resultJson`, the recorded result, says how much of a large change
 * was done. Returns undefined for a payload that is not a valid intent, so
 * the reader falls back to the action's label.
 */
export function describeIntent(
  payloadJson: string,
  resultJson?: string
): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(payloadJson)
  } catch {
    return undefined
  }
  const checked = validateIntent(value)
  if (!checked.ok) return undefined
  const intent = checked.value
  switch (intent.kind) {
    case "email.markRead":
      return `Marked ${messages(intent.args.messageIds.length)} ${
        intent.args.read ? "read" : "unread"
      }${inConnector(intent.connector)}`
    case "email.archive":
      return `Archived ${messages(intent.args.messageIds.length)}${inConnector(intent.connector)}`
    case "email.label":
      return `Changed labels on ${messages(intent.args.messageIds.length)}${inConnector(intent.connector)}`
    case "email.sort": {
      const cleared = countIn(resultJson, "done") ?? intent.args.count
      const partly = countIn(resultJson, "partly") ?? 0
      return cleared === 0 && partly > 0
        ? `Changed ${emails(partly)}${inConnector(intent.connector)}, and moved none`
        : `Cleared ${emails(cleared)}${inConnector(intent.connector)}`
    }
    case "email.trash":
      return `Moved ${messages(intent.args.messageIds.length)} to trash${inConnector(intent.connector)}`
    case "email.untrash":
      return `Restored ${messages(intent.args.messageIds.length)} from trash${inConnector(intent.connector)}`
    case "things.complete_todo":
      return "Completed a to-do in Things"
    case "things.cancel_todo":
      return "Cancelled a to-do in Things"
    case "things.add_todo":
      return "Added a to-do in Things"
    case "things.update_todo":
      return "Updated a to-do in Things"
    case "things.schedule_todo":
      return "Scheduled a to-do in Things"
    case "things.add_project":
      return "Added a project in Things"
    case "reminder.create":
      return "Added a reminder"
    case "email.draft":
      return `Saved an email draft${inConnector(intent.connector)}`
    case "email.send":
      return `Sent an email${fromConnector(intent.connector)}`
    case "email.reply":
      return "Replied to an email"
    case "email.forward":
      return "Forwarded an email"
    case "calendar.create":
      return "Sent a calendar invitation"
    case "calendar.edit":
      return "Changed a calendar event"
    case "calendar.delete":
      return "Cancelled a calendar event"
    case "apple.event_create":
      return "Added an event in Apple Calendar"
    case "apple.event_update":
      return "Changed an event in Apple Calendar"
    case "apple.reminder_create":
      return "Added a reminder in Apple Reminders"
    case "apple.reminder_complete":
      return "Completed a reminder in Apple Reminders"
    case "messages.send":
      return "Sent a text message"
    case "file.create":
      return "Created a file"
    case "file.rename":
      return "Renamed a file"
    case "file.move":
      return "Moved a file"
    case "file.delete":
      return "Moved a file to eido's trash"
    case "confirm.field":
      return "Confirmed a detail from a document"
  }
}

/**
 * What a suggested change moved to, and who moved it, from the state change its audit row
 * recorded. Undefined for a move no sentence fits, so the reader falls back to the action's label.
 */
export function describeTransition(
  to: string,
  actor: GateAuditActor,
  reason: unknown
): string | undefined {
  const yours = actor === "approver"
  // Its time was up while it waited, or after it was approved and before it could run.
  if (isLapseReason(reason))
    return `${LAPSE_REASONS[reason]}, so eido let it go`
  if (reason === RESTORED_REASON)
    return "eido was restored from a backup and cannot tell whether this was done, so it let it go"
  switch (to) {
    case "proposed":
      return reason === RENEWED ? "You asked for it again" : undefined
    case "pending":
      return "Asked for your approval"
    case "approved":
      return yours ? "You approved it" : "Allowed by your rules"
    case "rejected":
      if (reason === "edited") return "Replaced by your edit"
      if (yours) return "You rejected it"
      if (reason === CLOSED_REASON)
        return actor === "policy"
          ? "Not allowed by your rules"
          : "Your rules no longer let this be done, so eido let it go"
      if (reason === AGAIN_REASON)
        return "Asked for again meanwhile, so eido let this one go"
      if (isSettledReason(reason)) return SETTLED_REASONS[reason]
      return actor === "policy"
        ? "Not allowed by eido's rules"
        : "Stopped, because it no longer matched what was shown"
    case "executed":
      return reason === RESOLVED_HAPPENED
        ? "You said that it went through"
        : undefined
    case "failed":
      return reason === RESOLVED_NOT_HAPPENED
        ? "You said that it did not go through"
        : undefined
    default:
      return undefined
  }
}
