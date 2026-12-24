import { validateIntent } from "@eido/schemas"
import type { GatePendingIntentList, Intent } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { plansKind } from "../batch-kinds"
import { confirmWaiting } from "../decisions/run"
import { isRemoteIntent, pendingIntents } from "../intents"

type Summary = GatePendingIntentList["intents"][number]

/** The list schema's limit on `title`. */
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

/** When a proposed new event would be; nothing for any other kind, or a payload that no longer checks out. */
function eventOf(payloadJson: string): Pick<Summary, "event"> {
  let checked: ReturnType<typeof validateIntent>
  try {
    checked = validateIntent(JSON.parse(payloadJson))
  } catch {
    return {}
  }
  if (
    !checked.ok ||
    (checked.value.kind !== "apple.event_create" &&
      checked.value.kind !== "calendar.create")
  )
    return {}
  const { start, end, allDay } = checked.value.args
  return { event: { start, end, allDay } }
}

/**
 * GET /approvals: the pending list with, for the owner's own to-dos, reminders and events
 * (`plansKind`), the title in the payload and the id of the to-do it is about, so a list says
 * what waits, when a new event would be, and the hash of each payload, which a tap on several names;
 * and, for any kind, how it is confirmed and that a remote assistant proposed it. Only the phone listener adds them: its
 * session can already read each full payload.
 * Core's list and the remote assistant's stay without them.
 */
export function namedPendingIntents(db: DatabaseSync): Summary[] {
  const payloads = new Map(
    db
      .prepare(
        "SELECT id, payload_json, payload_hash FROM intents WHERE state = 'pending'"
      )
      .all()
      .map((row) => [
        String(row["id"]),
        {
          json: String(row["payload_json"]),
          hash: String(row["payload_hash"]),
        },
      ])
  )
  return pendingIntents(db).map((summary) => {
    const payload = payloads.get(summary.id)
    return {
      ...summary,
      ...(isRemoteIntent(db, summary.id)
        ? { rationaleFrom: "gate" as const }
        : {}),
      confirm: confirmWaiting(db, {
        id: summary.id,
        kind: summary.kind,
        flagged: summary.injection !== undefined,
      }),
      ...(payload === undefined
        ? {}
        : {
            ...displayOf(summary.kind, payload.json),
            ...eventOf(payload.json),
            payloadHash: payload.hash,
          }),
    }
  })
}
