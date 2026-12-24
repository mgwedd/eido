import { validateIntent } from "@eido/schemas"
import type { GatePendingIntentList, Intent } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { BATCH_KINDS } from "../batch-kinds"
import { pendingIntents } from "../intents"

type Summary = GatePendingIntentList["intents"][number]

/** The list schema's limit on `title` and `subtitle`. */
const MAX_TITLE_CHARS = 300

/** What the payload itself calls the item, on one line, or undefined when it names none. */
function titleOf(args: Intent["args"]): string | undefined {
  const named = "title" in args ? args.title : undefined
  const text = named ?? ("text" in args ? args.text : undefined) ?? ""
  const line = text.trim().split(/[\r\n]/)[0] ?? ""
  return line.trim().slice(0, MAX_TITLE_CHARS) || undefined
}

/**
 * What a list may call one stored intent: the title in its payload and the to-do it is about, only
 * for the owner's own to-dos, reminders and events (`BATCH_KINDS`). None when the payload no longer
 * checks out.
 */
export function displayOf(
  intentKind: string,
  payloadJson: string
): Pick<Summary, "title" | "thingsTodoId"> {
  if (!BATCH_KINDS.has(intentKind)) return {}
  let checked: ReturnType<typeof validateIntent>
  try {
    checked = validateIntent(JSON.parse(payloadJson))
  } catch {
    return {}
  }
  if (!checked.ok) return {}
  const { kind, args } = checked.value
  const title = titleOf(args)
  return {
    ...(title === undefined ? {} : { title }),
    ...(kind.startsWith("things.") && "id" in args && args.id !== undefined
      ? { thingsTodoId: args.id }
      : {}),
  }
}

/**
 * Who a waiting text goes to: the handle, after the name when there is one. The name is isolated, so
 * that one written right to left cannot move the number after it. Left out when it is too long for a
 * list, never cut: a shortened handle could be read as another person's.
 */
export function recipientOf(
  intentKind: string,
  payloadJson: string
): Pick<Summary, "subtitle"> {
  if (intentKind !== "messages.send") return {}
  let checked: ReturnType<typeof validateIntent>
  try {
    checked = validateIntent(JSON.parse(payloadJson))
  } catch {
    return {}
  }
  if (!checked.ok || checked.value.kind !== "messages.send") return {}
  const { name, to } = checked.value.args
  const subtitle = name === undefined ? to : `\u2068${name}\u2069 (${to})`
  return subtitle.length > MAX_TITLE_CHARS ? {} : { subtitle }
}

/**
 * GET /approvals: the pending list with, for the owner's own to-dos, reminders and events
 * (`BATCH_KINDS`), the title in the payload and the id of the to-do it is about, so a list says
 * what waits, and for a text who it goes to. Only the phone listener adds them: its session can already read each full payload.
 * Core's list and the remote assistant's stay without them.
 */
export function namedPendingIntents(db: DatabaseSync): Summary[] {
  const payloads = new Map(
    db
      .prepare("SELECT id, payload_json FROM intents WHERE state = 'pending'")
      .all()
      .map((row) => [String(row["id"]), String(row["payload_json"])])
  )
  return pendingIntents(db).map((summary) => {
    const payload = payloads.get(summary.id)
    return payload === undefined
      ? summary
      : {
          ...summary,
          ...displayOf(summary.kind, payload),
          ...recipientOf(summary.kind, payload),
        }
  })
}
