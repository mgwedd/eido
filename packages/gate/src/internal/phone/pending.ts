import { validateIntent } from "@eido/schemas"
import type { GatePendingIntentList, Intent } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { plansKind } from "../batch-kinds"
import { isRemoteIntent, lapseFor, pendingIntents } from "../intents"
import { routineOf } from "../routines/record"
import { titleKept } from "../things/things-undo"
import { markUnseen } from "../unseen"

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

/** The most of one address or file name in a title. */
const MAX_NAME_CHARS = 200

function shortName(text: string): string {
  const marked = [...markUnseen(text)]
  return marked.length <= MAX_NAME_CHARS
    ? marked.join("")
    : `${marked.slice(0, MAX_NAME_CHARS).join("")}…`
}

/** "dana@example.invalid and 2 more", copies counted, or undefined for a draft that names nobody. */
function peopleOf(args: {
  to: readonly string[]
  cc?: readonly string[] | undefined
  bcc?: readonly string[] | undefined
}): string | undefined {
  const everyone = [...args.to, ...(args.cc ?? []), ...(args.bcc ?? [])]
  const [first] = everyone
  if (first === undefined) return undefined
  const more =
    everyone.length > 1 ? ` and ${String(everyone.length - 1)} more` : ""
  return `${shortName(first)}${more}`
}

/**
 * Who a waiting email goes to, or the name a file has now, in the words of its own approval. Never
 * a subject or any of the text: those are read in the approval, whole.
 */
function reachOf(intent: Intent): string | undefined {
  const about = (words: string, named: string | undefined, after = "") =>
    named === undefined ? undefined : `${words} ${named}${after}`
  const file = (path: string) => shortName(path.split("/").at(-1) || path)
  switch (intent.kind) {
    case "email.send":
      return about("Email to", peopleOf(intent.args))
    case "email.draft":
      return about("Draft to", peopleOf(intent.args))
    case "email.reply":
      return about("Reply to", peopleOf(intent.args))
    case "email.forward":
      return about("Forward to", peopleOf(intent.args))
    case "file.create":
      return about("Create", file(intent.args.path))
    case "file.rename":
      return about("Rename", file(intent.args.path))
    case "file.move":
      return about("Move", file(intent.args.path))
    case "file.delete":
      return about("Move", file(intent.args.path), " to trash")
    default:
      return undefined
  }
}

/**
 * What only the list of waiting proposals says: who an email goes to or which file it is, and when
 * a proposed new event would be. Nothing when the payload no longer checks out.
 */
function waitingOf(payloadJson: string): Pick<Summary, "title" | "event"> {
  let checked: ReturnType<typeof validateIntent>
  try {
    checked = validateIntent(JSON.parse(payloadJson))
  } catch {
    return {}
  }
  if (!checked.ok) return {}
  const { kind, args } = checked.value
  if (kind === "apple.event_create" || kind === "calendar.create") {
    const { start, end, allDay } = args
    return { event: { start, end, allDay } }
  }
  const title = reachOf(checked.value)
  return title === undefined ? {} : { title }
}

/** Who a stored email would go to or which file it is about; nothing when it names neither. */
export function reachIn(payloadJson: string): Pick<Summary, "title"> {
  const { title } = waitingOf(payloadJson)
  return title === undefined ? {} : { title }
}

/**
 * GET /approvals: the pending list with, for the owner's own to-dos, reminders and events
 * (`plansKind`), the title in the payload and the id of the to-do it is about, so a list says
 * what waits, who a waiting email goes to, which file it is, when a new event would be, and the hash
 * of each payload, which a tap on several names;
 * and, for any kind, that a remote assistant proposed it, or which routine did. Only the phone listener adds them: its
 * session can already read each full payload.
 * Core's list and the remote assistant's stay without them.
 */
export function namedPendingIntents(db: DatabaseSync): Summary[] {
  const stored = db.prepare(
    "SELECT payload_json, payload_hash FROM intents WHERE id = ?"
  )
  return pendingIntents(db).map((summary) => {
    const routine = routineOf(db, summary.id)
    const row = stored.get(summary.id)
    const json = String(row?.["payload_json"])
    const lapse = lapseFor(db, summary.id)
    return {
      ...summary,
      ...(routine === undefined ? {} : { routine }),
      ...(lapse === undefined
        ? {}
        : { lapsesAt: new Date(lapse.at).toISOString() }),
      ...(isRemoteIntent(db, summary.id)
        ? { rationaleFrom: "gate" as const }
        : {}),
      ...(row === undefined
        ? {}
        : {
            ...displayOf(summary.kind, json),
            ...waitingOf(json),
            payloadHash: String(row["payload_hash"]),
          }),
    }
  })
}
