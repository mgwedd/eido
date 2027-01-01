import type { GatePendingIntentList, Intent } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { plansKind } from "../batch-kinds"
import { EIDO } from "../decisions/places"
import { lapseFor, partyOf, pendingIntents } from "../intents"
import { routineOf } from "../routines/record"
import { intentIn } from "../stored-intent"
import { titleKept } from "../things/things-undo"
import { markUnseen } from "../unseen"

type Summary = GatePendingIntentList["intents"][number]

/** The list schema's limit on `title` and `subtitle`. */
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
  const intent = plansKind(intentKind) ? intentIn(payloadJson) : undefined
  if (intent === undefined) return {}
  const { kind, args } = intent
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
 * Who a text goes to: the handle, after the name when there is one. The name is isolated, so that
 * one written right to left cannot move the number after it.
 */
const recipientOf = ({ name, to }: { name?: string; to: string }): string =>
  name === undefined
    ? shortName(to)
    : `\u2068${shortName(name)}\u2069 (${shortName(to)})`

/**
 * Who an email or text goes to, or the name a file has before the change, in the words of its
 * approval. Never a subject or any of the text: those are read in the approval, whole.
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
    case "messages.send":
      return about("Text to", recipientOf(intent.args))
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
 * What the lists of what waits and of what did not run call one change: `displayOf`, or who an
 * email or a text goes to or which file it is. Nothing when the payload no longer checks out.
 */
export function namedIn(
  intentKind: string,
  payloadJson: string
): Pick<Summary, "title" | "thingsTodoId"> {
  const intent = intentIn(payloadJson)
  const title = intent === undefined ? undefined : reachOf(intent)
  return title === undefined ? displayOf(intentKind, payloadJson) : { title }
}

/** When a proposed new event would be, and which mail connection an inbox clearing is for. */
function whenOrWhere(
  payloadJson: string
): Pick<Summary, "event" | "connector"> {
  const intent = intentIn(payloadJson)
  if (intent?.kind === "email.sort") return { connector: intent.connector }
  if (
    intent?.kind !== "apple.event_create" &&
    intent?.kind !== "calendar.create"
  )
    return {}
  const { start, end, allDay } = intent.args
  return { event: { start, end, allDay } }
}

/** When a change was first asked for: an edit is a new intent in place of the one it was made from. */
const ASKED_AT = `WITH RECURSIVE made (id, edited_from, created_at) AS (
    SELECT id, edited_from, created_at FROM intents WHERE id = ? UNION
    SELECT i.id, i.edited_from, i.created_at FROM intents i JOIN made m ON i.id = m.edited_from)
  SELECT created_at FROM made WHERE edited_from IS NULL`

/**
 * GET /approvals: the pending list with, for the owner's own to-dos, reminders and events
 * (`plansKind`), the title in the payload and the id of the to-do it is about, so a list says
 * what waits, who a waiting email or text goes to, which file it is, when a new event would be,
 * which mail an inbox clearing is for, and the hash of each payload, which a tap on several names;
 * and, for any kind, how it is confirmed and that a remote assistant proposed it, or which routine
 * did. An edited one keeps its place and the time it was first asked for. Only the phone listener
 * adds them: its session can already read each full payload.
 * Core's list and the remote assistant's stay without them.
 */
export function namedPendingIntents(db: DatabaseSync): Summary[] {
  const stored = db.prepare(
    "SELECT payload_json, payload_hash FROM intents WHERE id = ?"
  )
  const asked = db.prepare(ASKED_AT)
  const named = pendingIntents(db).map((summary) => {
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
      ...(summary.editedFrom === undefined
        ? {}
        : { createdAt: String(asked.get(summary.id)?.["created_at"]) }),
      ...(partyOf(db, summary.id) !== EIDO
        ? { rationaleFrom: "gate" as const }
        : {}),
      ...(row === undefined
        ? {}
        : {
            ...namedIn(summary.kind, json),
            ...whenOrWhere(json),
            payloadHash: String(row["payload_hash"]),
          }),
    }
  })
  return named.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}
