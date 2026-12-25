import type { DatabaseSync } from "node:sqlite"
import { containsAddress } from "@eido/gate"
import type { GateAssistantReplyTracking } from "@eido/schemas"
import { itemWithoutSecrets } from "../access/text"
import { counterpartyReader } from "../index/counterparty"
import type { ReplyDirection } from "../index/counterparty"

// Core's answer to the gate's reply_tracking job (#1337, ADR 0018 amendment): counts and ages of
// the open reply obligations (obligations/replies.ts), and the oldest threads with the other
// party's display name and the subject. Never an address, a body or an attachment: a name or
// subject that holds one (by the gate's detector, which the gate applies again) is dropped. A text
// conversation is not counted or listed: nothing about the owner's texts leaves the Mac (ADR 0017).

export const MAX_THREADS = 25
const MAX_SUBJECT = 200
const DAY_MS = 86_400_000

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

/** The subject, without a password that it or the mail gives away. */
function subjectOf(title: string | null, body: string | null): string | null {
  const subject = itemWithoutSecrets({
    title: title ?? "",
    text: body ?? "",
  }).title.trim()
  return subject === "" || containsAddress(subject)
    ? null
    : subject.slice(0, MAX_SUBJECT)
}

/**
 * The open replies owed and waited on, read from core's obligation index. `sensitive` says whether
 * the thread a mail is in is about a sensitive subject (`access/look.ts`).
 */
export function replyTracking(
  db: DatabaseSync,
  now: Date,
  sensitive: (mail: string) => boolean
): GateAssistantReplyTracking {
  const rows = db
    .prepare(
      `SELECT o.direction, o.party, o.doc_id, dt.title, dt.occurred_at
       FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id
       LEFT JOIN document_text dt ON dt.sha256 = d.sha256
       WHERE o.status = 'open' AND o.direction IN ('owed', 'waiting')
         AND d.source <> 'messages'
       ORDER BY dt.occurred_at ASC NULLS LAST, o.id ASC`
    )
    .all()
  const nameOf = counterpartyReader(db)
  const bodyOf = db.prepare("SELECT body FROM document_text WHERE sha256 = ?")
  const tallies: Record<ReplyDirection, Tally> = {
    owed: { count: 0, oldestDays: null },
    waiting: { count: 0, oldestDays: null },
  }
  const threads: GateAssistantReplyTracking["threads"] = []
  for (const row of rows) {
    const direction: ReplyDirection =
      row["direction"] === "owed" ? "owed" : "waiting"
    const days = ageDays(text(row, "occurred_at"), now)
    const tally = tallies[direction]
    tally.count++
    if (days !== null && (tally.oldestDays === null || days > tally.oldestDays))
      tally.oldestDays = days
    if (threads.length < MAX_THREADS) {
      threads.push({
        direction,
        counterparty: nameOf(
          text(row, "doc_id"),
          text(row, "party"),
          direction
        ),
        subject: subjectOf(
          text(row, "title"),
          text(bodyOf.get(text(row, "doc_id")) ?? {}, "body")
        ),
        days,
        sensitive: sensitive(String(row["doc_id"])),
      })
    }
  }
  return { owed: tallies.owed, waiting: tallies.waiting, threads }
}
