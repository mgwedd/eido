import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantReplyTracking } from "@eido/schemas"

// Core's answer to the gate's reply_tracking job (#1337, ADR 0018 amendment): counts and ages of
// the open reply obligations (obligations/replies.ts), and the oldest threads with the other
// party's display name and the subject. Never an address, a body or an attachment.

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

/**
 * The counterparty's display name on the thread's last message: its sender when the owner owes the
 * reply, else its first recipient. A name that holds an address is no name.
 */
function counterparty(
  names: readonly Row[],
  direction: Direction
): string | null {
  const roles = direction === "owed" ? ["from"] : ["to", "cc"]
  for (const role of roles) {
    for (const row of names) {
      const name = text(row, "name")?.trim()
      if (text(row, "role") !== role || name === undefined || name === "")
        continue
      return name.includes("@") ? null : name.slice(0, MAX_NAME)
    }
  }
  return null
}

function subjectOf(title: string | null): string | null {
  const subject = title?.trim()
  return subject === undefined || subject === ""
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
      `SELECT o.direction, o.doc_id, dt.title, dt.occurred_at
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
    if (threads.length < MAX_THREADS)
      threads.push({
        direction,
        counterparty: counterparty(names.all(text(row, "doc_id")), direction),
        subject: subjectOf(text(row, "title")),
        days,
      })
  }
  return { owed: tallies.owed, waiting: tallies.waiting, threads }
}
