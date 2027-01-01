import type { DatabaseSync } from "node:sqlite"
import type { Between } from "@eido/schemas"
import { EIDO } from "./decisions/places"
import { partyOf } from "./intents"
import {
  between,
  namesIn,
  realText,
  RECIPIENT_FIELDS,
  writtenTexts,
} from "./written"
import type { WrittenText } from "./written"

// What a connector's own proposals became (ADR 0025): the items they made or changed, and the
// emails. It is read from the control database alone, so it holds while the table of stand-ins
// cannot be read. An item is known by the id its write came back with, and an email by its subject.

/** What an item is, apart from its id. */
export const ITEM_KINDS = ["todo", "project", "reminder", "event"] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

const MAKES: Readonly<Record<string, ItemKind>> = {
  "things.add_todo": "todo",
  "things.add_project": "project",
  "apple.reminder_create": "reminder",
  "apple.event_create": "event",
}
const CHANGES: Readonly<Record<string, ItemKind>> = {
  "things.update_todo": "todo",
  "apple.event_update": "event",
}

/** One write of a party to one item. */
export type ItemWrite = {
  item: ItemKind
  /** The item's id; undefined for one whose making has not come back with it. */
  id: string | undefined
  /** It made the item, so everything on it goes back to this proposal. */
  made: boolean
  /** It is known to have happened. */
  sure: boolean
  /** The hash of what was written, when stand-ins were in it (`ProposeInput.wording`). */
  wording: string | null
  texts: readonly WrittenText[]
  /** When it began: an item that is older is not one it made. */
  since: string
}

/** One email of a party that was sent, or may have been. */
export type MailWrite = {
  /** Someone is in it by a stand-in. */
  byStandIn: boolean
  /** The party wrote an address on it itself. */
  byAddress: boolean
  /** Its subject and its text as the party wrote them, around the names eido put in. */
  subject: Between
  body: Between
  /** Its subject as it was sent, when the owner changed that before they approved it. */
  changed: string | undefined
  /** When it began: a mail that is older is no answer to it. */
  since: string
}

/** One text of a party that was sent, or may have been, as the owner approved it. */
export type TextWrite = {
  party: string
  conversation: string
  text: string
  since: string
}

type Row = Record<string, unknown>

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null
const isRecord = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The arguments of a stored proposal; undefined for one that can no longer be read. */
function argsOf(row: Row): Row | undefined {
  try {
    const payload: unknown = JSON.parse(String(row["payload_json"]))
    return isRecord(payload) && isRecord(payload["args"])
      ? payload["args"]
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The proposals that ran or may have, in the order they ended, and last those that have not. Each
 * that was tried may have: a script can stop halfway, and the owner may not have looked at all of an
 * item when they say that nothing happened. One that was approved and never tried has written nothing.
 */
const tried = (
  where: string
) => `SELECT i.id, i.kind, i.party, i.wording, i.written, i.payload_json,
    e.upstream_ref, coalesce(a.started_at, i.created_at) AS since, u.result AS undone,
    coalesce(e.audit_seq, (SELECT max(v.audit_seq) FROM intent_events v
      WHERE v.intent_id = i.id AND v.to_state = i.state AND i.state <> 'approved')) AS ended,
    i.state = 'executed' AND (t.intent_id IS NULL OR u.intent_id IS NOT NULL) AS sure
  FROM intents i
  LEFT JOIN execution_attempts a ON a.intent_id = i.id AND a.direction = 'execute'
  LEFT JOIN executions e ON e.intent_id = i.id
  LEFT JOIN execution_attempts t ON t.intent_id = i.id AND t.direction = 'undo'
  LEFT JOIN execution_undos u ON u.intent_id = i.id
  WHERE (i.state = 'executed' OR a.intent_id IS NOT NULL) AND ${where}
  ORDER BY ended IS NULL, ended, i.rowid`

/** The fields an undo left as they were, since the owner had changed them. */
function notPutBack(result: string): readonly unknown[] {
  const undone: unknown = JSON.parse(result)
  const kept = isRecord(undone) ? undone["notPutBack"] : undefined
  return Array.isArray(kept) ? kept : []
}

function itemWrite(row: Row): ItemWrite[] {
  const kind = String(row["kind"])
  const made = MAKES[kind]
  const item = made ?? CHANGES[kind]
  if (item === undefined) return []
  const undone = text(row["undone"])
  const kept = undone === null ? undefined : notPutBack(undone)
  // Once it is undone, only what the owner had changed still goes back to it.
  const texts = writtenTexts(row["written"]).filter(
    ({ key }) => kept === undefined || kept.includes(key)
  )
  if (kept !== undefined && texts.length === 0) return []
  const id = text(
    made === undefined ? argsOf(row)?.["id"] : row["upstream_ref"]
  )
  return [
    {
      item,
      id: id ?? undefined,
      made: made !== undefined,
      sure: row["sure"] === 1 && id !== null,
      wording: text(row["wording"]),
      texts,
      since: String(row["since"]),
    },
  ]
}

/**
 * What a party wrote to items by stand-in, and in plain words to those same items, oldest first.
 * The plain ones count too: a field that was written again since no longer holds the earlier text.
 */
export function itemWrites(db: DatabaseSync, party: string): ItemWrite[] {
  if (
    db
      .prepare(
        "SELECT 1 FROM intents WHERE party = ? AND wording IS NOT NULL LIMIT 1"
      )
      .get(party) === undefined
  )
    return []
  const writes = db
    .prepare(
      tried(`i.party = ? AND i.written IS NOT NULL
        AND (i.wording IS NOT NULL OR i.kind IN ('things.update_todo', 'apple.event_update'))`)
    )
    .all(party)
    .flatMap(itemWrite)
  const same = (a: ItemWrite, b: ItemWrite) =>
    a.item === b.item && a.id === b.id
  return writes.filter(
    (write) =>
      write.wording !== null ||
      writes.some((other) => other.wording !== null && same(write, other))
  )
}

function mailWrite(row: Row): MailWrite {
  const args = argsOf(row)
  // Before the texts were kept, whoever proposed an email knew everyone on it by address.
  const texts = row["written"] === null ? [] : writtenTexts(row["written"])
  const written = (key: string) =>
    texts.find((one) => one.key === key) ?? {
      key,
      parts: [text(args?.[key]) ?? ""],
    }
  const subject = written("subject")
  const real = realText(subject)
  const sent = text(args?.["subject"]) ?? real
  return {
    byStandIn: row["wording"] !== null,
    byAddress:
      row["written"] === null ||
      texts.some(
        (one) => RECIPIENT_FIELDS.includes(one.key) && namesIn(one).length === 0
      ),
    subject: between(subject),
    body: between(written("body")),
    changed: real.trim() === sent.trim() ? undefined : sent,
    since: String(row["since"]),
  }
}

/** The emails a party proposed that were sent, or may have been, oldest first. */
export const mailWrites = (db: DatabaseSync, party: string): MailWrite[] =>
  db
    .prepare(
      tried("(i.party = ? OR i.party IS NULL) AND i.kind = 'email.send'")
    )
    .all(party)
    .filter(
      (row) =>
        row["party"] === party || partyOf(db, String(row["id"])) === party
    )
    .map(mailWrite)

/** The texts that anyone but eido proposed and that were sent, or may have been, oldest first. */
export const textWrites = (db: DatabaseSync): TextWrite[] =>
  db
    .prepare(tried("i.kind = 'messages.send'"))
    .all()
    .flatMap((row) => {
      const party = partyOf(db, String(row["id"]))
      const args = argsOf(row)
      const conversation = text(args?.["conversation"])
      const words = text(args?.["text"])
      return party === EIDO || conversation === null || words === null
        ? []
        : [{ party, conversation, text: words, since: String(row["since"]) }]
    })
