import type { DatabaseSync } from "node:sqlite"
import { containsAddress } from "@eido/gate"
import type { GateAssistantReplyTracking } from "@eido/schemas"

// Core's answer to the gate's reply_tracking job (#1337, ADR 0018 amendment): counts and ages of
// the open reply obligations (obligations/replies.ts), and the oldest threads with the other
// party's display name and the subject. Never an address, a body or an attachment: a name or
// subject that holds one (by the gate's detector, which the gate applies again) is dropped.

export const MAX_THREADS = 25
const MAX_SUBJECT = 200
const MAX_NAME = 100
const DAY_MS = 86_400_000

type Direction = "owed" | "waiting"
type Tally = GateAssistantReplyTracking["owed"]
type Row = Record<string, unknown>

const text = (row: Row, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null

/** Whole days from `occurredAt` to `now`, or null when it is missing or unreadable. */
function ageDays(occurredAt: string | null, now: Date): number | null {
  if (occurredAt === null) return null
  const at = Date.parse(occurredAt)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS))
}

/** Consecutive runs of the same name: ingest stores one name_keys row per token of a name. */
function nameRuns(names: readonly Row[], role: string): string[] {
  const runs: string[] = []
  let last: string | null = null
  for (const row of names) {
    if (text(row, "role") !== role) {
      last = null
      continue
    }
    const name = text(row, "name") ?? ""
    if (name !== last) runs.push(name)
    last = name
  }
  return runs
}

/**
 * The display name of the obligation's party: the address the obligation index chose, which is
 * never one of the owner's own (obligations/replies.ts), matched to the name in the same place of
 * the same header. When the names cannot be lined up with the addresses one to one, or the name
 * holds an address, there is no name.
 */
function counterparty(
  party: string | null,
  addresses: readonly Row[],
  names: readonly Row[],
  direction: Direction
): string | null {
  if (party === null) return null
  const wanted = party.toLowerCase()
  for (const role of direction === "owed" ? ["from"] : ["to", "cc"]) {
    const held = addresses.filter((row) => text(row, "role") === role)
    const index = held.findIndex(
      (row) => text(row, "address")?.toLowerCase() === wanted
    )
    if (index < 0) continue
    const runs = nameRuns(names, role)
    if (runs.length !== held.length) return null
    const name = runs[index]?.trim() ?? ""
    return name === "" || containsAddress(name) ? null : name.slice(0, MAX_NAME)
  }
  return null
}

function subjectOf(title: string | null): string | null {
  const subject = title?.trim()
  return subject === undefined || subject === "" || containsAddress(subject)
    ? null
    : subject.slice(0, MAX_SUBJECT)
}

/** The open replies owed and waited on, read from core's obligation index. */
export function replyTracking(
  db: DatabaseSync,
  now: Date
): GateAssistantReplyTracking {
  const rows = db
    .prepare(
      `SELECT o.direction, o.party, o.doc_id, dt.title, dt.occurred_at
       FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id
       LEFT JOIN document_text dt ON dt.sha256 = d.sha256
       WHERE o.status = 'open' AND o.direction IN ('owed', 'waiting')
       ORDER BY dt.occurred_at ASC NULLS LAST, o.id ASC`
    )
    .all()
  const names = db.prepare(
    "SELECT role, name FROM name_keys WHERE sha256 = ? ORDER BY rowid"
  )
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const tallies: Record<Direction, Tally> = {
    owed: { count: 0, oldestDays: null },
    waiting: { count: 0, oldestDays: null },
  }
  const threads: GateAssistantReplyTracking["threads"] = []
  for (const row of rows) {
    const direction: Direction =
      row["direction"] === "owed" ? "owed" : "waiting"
    const days = ageDays(text(row, "occurred_at"), now)
    const tally = tallies[direction]
    tally.count++
    if (days !== null && (tally.oldestDays === null || days > tally.oldestDays))
      tally.oldestDays = days
    if (threads.length < MAX_THREADS) {
      const doc = text(row, "doc_id")
      threads.push({
        direction,
        counterparty: counterparty(
          text(row, "party"),
          addresses.all(doc),
          names.all(doc),
          direction
        ),
        subject: subjectOf(text(row, "title")),
        days,
      })
    }
  }
  return { owed: tallies.owed, waiting: tallies.waiting, threads }
}
