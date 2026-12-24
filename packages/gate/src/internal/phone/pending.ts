import { validateIntent } from "@eido/schemas"
import type { GatePendingIntentList, Intent } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { plansKind } from "../batch-kinds"
import { pendingIntents } from "../intents"
import { titleKept } from "../things/things-undo"

type Summary = GatePendingIntentList["intents"][number]

/** The list schema's limit on `title`. */
const MAX_TITLE_CHARS = 300

/** What the payload itself calls the item, on one line, or undefined when it names none. */
function titleOf(args: Intent["args"]): string | undefined {
  const named = "title" in args ? args.title : undefined
  return oneLine(named ?? ("text" in args ? args.text : undefined) ?? "")
}

const oneLine = (text: string): string | undefined => {
  const line = text.trim().split(/[\r\n]/)[0] ?? ""
  return line.trim().slice(0, MAX_TITLE_CHARS) || undefined
}

/**
 * `displayOf` for a change that was made. Where the payload names a to-do only by its id, it is
 * called what it was when it was changed, as the state kept for its undo says.
 */
export function displayOfChange(
  intentKind: string,
  payloadJson: string,
  inverseJson: unknown
): Pick<Summary, "title" | "thingsTodoId"> {
  const display = displayOf(intentKind, payloadJson)
  if (display.title !== undefined || typeof inverseJson !== "string")
    return display
  const title = oneLine(titleKept(JSON.parse(inverseJson)) ?? "")
  return title === undefined || !plansKind(intentKind)
    ? display
    : { ...display, title }
}

/**
 * What a list may call one stored intent: the title in its payload and the to-do it is about, only
 * for the owner's own to-dos, reminders and events (`plansKind`). None when the payload no longer
 * checks out.
 */
export function displayOf(
  intentKind: string,
  payloadJson: string
): Pick<Summary, "title" | "thingsTodoId"> {
  if (!plansKind(intentKind)) return {}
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
 * GET /approvals: the pending list with, for the owner's own to-dos, reminders and events
 * (`plansKind`), the title in the payload and the id of the to-do it is about, so a list says
 * what waits, and the hash of each payload, which a tap on several names. Only the phone listener
 * adds them: its session can already read each full payload.
 * Core's list and the remote assistant's stay without them.
 */
export function namedPendingIntents(db: DatabaseSync): Summary[] {
  const stored = db.prepare(
    "SELECT payload_json, payload_hash FROM intents WHERE id = ?"
  )
  return pendingIntents(db).map((summary) => {
    const row = stored.get(summary.id)
    return row === undefined
      ? summary
      : {
          ...summary,
          ...displayOf(summary.kind, String(row["payload_json"])),
          payloadHash: String(row["payload_hash"]),
        }
  })
}
