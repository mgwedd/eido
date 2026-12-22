import type { DatabaseSync } from "node:sqlite"
import type { SourceSpan } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { readLatestDigest } from "../digest/cache"
import { counterpartyReader } from "../index/counterparty"
import type { ReplyDirection } from "../index/counterparty"
import { coverageLine, windowCoverage } from "./coverage"
import { addDays, daysBetween, localParts, parseTime } from "./local-time"
import { listDigestEvents, markShownInBrief } from "../triage/store"
import { getBrief, insertBrief, latestWindowEnd } from "./store"
import {
  clip,
  formatDay,
  localDay,
  obligationLabel,
  plural,
  replyLabel,
} from "./text"
import type {
  Brief,
  BriefConfig,
  BriefDeferredLine,
  BriefItemLine,
  BriefLine,
  BriefSource,
} from "./types"

const FIRST_WINDOW_MS = 24 * 60 * 60 * 1000

type Row = Record<string, unknown>

/** Where an item sorts: the group first, then how far its date is from today. */
type Rank = { group: number; distance: number; upcoming: number }
type Ranked = { line: BriefItemLine; rank: Rank }
type Pending = { lines: Ranked[]; skipped: number }

/** Obligations with a date, then replies, then obligations without one, then fields to confirm. */
const GROUP = { dated: 0, reply: 1, undated: 2, needsYou: 3 } as const

/** What the line builders share: the database, the brief's local day and the name lookup. */
type Context = {
  db: DatabaseSync
  today: string
  timezone: string
  nameOf: ReturnType<typeof counterpartyReader>
}

function validate(cfg: BriefConfig): void {
  parseTime(cfg.time)
  if (!Number.isInteger(cfg.dueWithinDays) || cfg.dueWithinDays < 0)
    throw new RangeError("dueWithinDays must be a nonnegative integer")
  if (!Number.isInteger(cfg.maxLines) || cfg.maxLines < 1)
    throw new RangeError("maxLines must be a positive integer")
  if (!Number.isInteger(cfg.maxDeferred) || cfg.maxDeferred < 1)
    throw new RangeError("maxDeferred must be a positive integer")
  if (!(cfg.confirmThreshold >= 0 && cfg.confirmThreshold <= 1))
    throw new RangeError("confirmThreshold must be between 0 and 1")
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const textOf = (row: Row, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null

function spanOf(value: unknown): SourceSpan | undefined {
  if (!isRecord(value)) return undefined
  const { start, end, message_id: messageId, page } = value
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start
  )
    return undefined
  return {
    start,
    end,
    ...(typeof messageId === "string" ? { message_id: messageId } : {}),
    ...(typeof page === "number" ? { page } : {}),
  }
}

function parseSpan(json: unknown): SourceSpan | undefined {
  if (typeof json !== "string") return undefined
  try {
    return spanOf(JSON.parse(json))
  } catch {
    return undefined
  }
}

function sourceOf(docSha256: string, span: SourceSpan): BriefSource {
  return {
    docSha256,
    ...(span.message_id === undefined ? {} : { messageId: span.message_id }),
    ...(span.page === undefined ? {} : { page: span.page }),
    start: span.start,
    end: span.end,
  }
}

/** The first line of a cached digest of the document, else of its thread; none when not cached. */
function detailFor(
  db: DatabaseSync,
  docId: string,
  threadId: string | null
): BriefItemLine["detail"] {
  const stored =
    readLatestDigest(db, "document", docId) ??
    (threadId === null ? undefined : readLatestDigest(db, "thread", threadId))
  const first = stored?.lines[0]
  return first === undefined
    ? undefined
    : { text: first.text, cites: first.cites }
}

const OBLIGATION_SELECT = `SELECT o.id, o.party, o.action, o.direction, o.due_at, o.doc_id,
    o.source_span, o.thread_id, o.status, dt.title, dt.occurred_at
  FROM obligations o
  JOIN documents d ON d.sha256 = o.doc_id
  LEFT JOIN document_text dt ON dt.sha256 = o.doc_id`

const directionOf = (row: Row): ReplyDirection | null =>
  row["direction"] === "owed" || row["direction"] === "waiting"
    ? row["direction"]
    : null

/**
 * The wording of one obligation. A reply is built from its parts, never from the stored action,
 * which names the party by address.
 */
function wordingOf(
  ctx: Context,
  row: Row
): { label: string; dueDay: string | null; waited: number | null } {
  const party = textOf(row, "party")
  const docId = textOf(row, "doc_id")
  const direction = directionOf(row)
  const dueDay = textOf(row, "due_at")
  if (direction !== null) {
    const occurred = textOf(row, "occurred_at")
    const day = occurred === null ? null : localDay(occurred, ctx.timezone)
    const waited =
      day === null ? null : Math.max(0, daysBetween(day, ctx.today))
    const label = replyLabel({
      direction,
      who: ctx.nameOf(docId, party, direction) ?? party,
      subject: textOf(row, "title"),
      waited,
    })
    return { label, dueDay, waited }
  }
  const name =
    party === null
      ? null
      : (ctx.nameOf(docId, party, "owed") ??
        ctx.nameOf(docId, party, "waiting"))
  return {
    label: obligationLabel(String(row["action"]), party, name),
    dueDay,
    waited: null,
  }
}

function rankOf(
  today: string,
  reply: boolean,
  dueDay: string | null,
  waited: number | null
): Rank {
  if (reply)
    return {
      group: GROUP.reply,
      distance: waited ?? Number.MAX_SAFE_INTEGER,
      upcoming: 0,
    }
  if (dueDay === null) return { group: GROUP.undated, distance: 0, upcoming: 0 }
  const days = daysBetween(today, dueDay)
  return {
    group: GROUP.dated,
    distance: Math.abs(days),
    upcoming: days > 0 ? 1 : 0,
  }
}

function obligationLines(
  ctx: Context,
  rows: Row[],
  kind: "overdue" | "due" | "changed"
): Pending {
  const lines: Ranked[] = []
  let skipped = 0
  for (const row of rows) {
    const docId = String(row["doc_id"])
    const span = parseSpan(row["source_span"])
    if (span === undefined) {
      skipped += 1
      continue
    }
    const reply = directionOf(row) !== null
    const { label, dueDay, waited } = wordingOf(ctx, row)
    let text: string
    if (kind === "changed") {
      // Created in the window (its source document was ingested in it) reads as new; any other
      // change to an open obligation (reopened, due date moved) reads as updated.
      const state = row["created"] === 1 ? "New" : "Updated"
      text = reply
        ? `${state}: ${label}`
        : `${state}: ${label}${dueDay === null ? "" : `, due ${formatDay(dueDay, ctx.today)}`}`
    } else if (reply || dueDay === null) {
      text = label
    } else if (kind === "overdue") {
      text = `${label}: ${plural(daysBetween(dueDay, ctx.today), "day", "days")} overdue`
    } else {
      text =
        dueDay === ctx.today
          ? `${label}: due today`
          : `${label}: due ${formatDay(dueDay, ctx.today)}`
    }
    const detail = detailFor(ctx.db, docId, textOf(row, "thread_id"))
    lines.push({
      line: {
        text,
        kind,
        ledger: { type: "obligation", id: String(row["id"]) },
        source: sourceOf(docId, span),
        ...(reply ? { reply } : {}),
        ...(detail === undefined ? {} : { detail }),
      },
      rank: rankOf(ctx.today, reply, dueDay, waited),
    })
  }
  return { lines, skipped }
}

function selectObligations(
  ctx: Context,
  horizon: string,
  windowStart: string,
  windowEnd: string
): Pending {
  const overdue = ctx.db
    .prepare(
      `${OBLIGATION_SELECT}
       WHERE o.status = 'open' AND o.due_at < ? ORDER BY o.id`
    )
    .all(ctx.today)
  const due = ctx.db
    .prepare(
      `${OBLIGATION_SELECT}
       WHERE o.status = 'open' AND o.due_at >= ?
         AND o.due_at <= ?
       ORDER BY o.id`
    )
    .all(ctx.today, horizon)
  // Changed in the window: the obligation's change time (#481) is in it, set on creation and on a
  // status or due-date change. Re-ingesting its source does not move it. Obligations already
  // listed as overdue or due are not repeated.
  const changed = ctx.db
    .prepare(
      `SELECT o.id, o.party, o.action, o.direction, o.due_at, o.doc_id, o.source_span,
         o.thread_id, dt.title, dt.occurred_at,
         (d.ingested_at > ? AND d.ingested_at <= ?) AS created
       FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id
       LEFT JOIN document_text dt ON dt.sha256 = o.doc_id
       WHERE o.status = 'open'
         AND (o.due_at IS NULL OR o.due_at > ?)
         AND o.updated_at > ? AND o.updated_at <= ?
       ORDER BY o.id`
    )
    .all(windowStart, windowEnd, horizon, windowStart, windowEnd)
  const parts = [
    obligationLines(ctx, overdue, "overdue"),
    obligationLines(ctx, due, "due"),
    obligationLines(ctx, changed, "changed"),
  ]
  return {
    lines: parts.flatMap((part) => part.lines),
    skipped: parts.reduce((sum, part) => sum + part.skipped, 0),
  }
}

/** Unconfirmed extractions with a field below the threshold, lowest confidence first per row. */
function selectNeedsYou(db: DatabaseSync, threshold: number): Pending {
  const rows = db
    .prepare(
      `SELECT e.id, e.doc_id, e.fields_json, c.field
       FROM extractions e
       JOIN extraction_field_confidence c ON c.extraction_id = e.id
       WHERE e.status = 'extracted' AND e.confirmed_at IS NULL AND c.confidence < ?
       ORDER BY e.id, c.confidence, c.field`
    )
    .all(threshold)
  const lines: Ranked[] = []
  let skipped = 0
  const seen = new Set<string>()
  for (const row of rows) {
    const id = String(row["id"])
    if (seen.has(id)) continue
    seen.add(id)
    const field = String(row["field"])
    const fields: unknown = JSON.parse(String(row["fields_json"]))
    const entry = isRecord(fields) ? fields[field] : undefined
    const raw = isRecord(entry) ? entry["raw"] : undefined
    const span = isRecord(entry) ? spanOf(entry["span"]) : undefined
    if (span === undefined || typeof raw !== "string") {
      skipped += 1
      continue
    }
    lines.push({
      line: {
        text: `Confirm ${field.replace(/_/g, " ")}: "${clip(raw)}"`,
        kind: "needs-you",
        ledger: { type: "extraction", id },
        source: sourceOf(String(row["doc_id"]), span),
      },
      rank: { group: GROUP.needsYou, distance: 0, upcoming: 0 },
    })
  }
  return { lines, skipped }
}

/** Stable, so equals keep the order they were read in. Overdue sorts before upcoming. */
function byRank(items: Ranked[]): BriefItemLine[] {
  return [...items]
    .sort(
      (a, b) =>
        a.rank.group - b.rank.group ||
        a.rank.distance - b.rank.distance ||
        a.rank.upcoming - b.rank.upcoming
    )
    .map((item) => item.line)
}

const REF = /^(obl|ext):(.+)$/

type Deferred = { line: BriefDeferredLine; score: number; at: string }

/**
 * The deferred line for the ledger row an event's `ref` names: "gone" when there is no such row,
 * "settled" when nothing is left to do about it.
 */
function deferredLine(
  ctx: Context,
  type: "obligation" | "extraction",
  id: string
): { line: BriefDeferredLine; at: string } | "gone" | "settled" {
  const ledger = { type, id }
  if (type === "obligation") {
    const row = ctx.db.prepare(`${OBLIGATION_SELECT} WHERE o.id = ?`).get(id)
    if (row === undefined) return "gone"
    if (row["status"] !== "open") return "settled"
    const reply = directionOf(row) !== null
    const { label, dueDay } = wordingOf(ctx, row)
    const due =
      reply || dueDay === null ? "" : `, due ${formatDay(dueDay, ctx.today)}`
    return {
      line: {
        text: `${label}${due}`,
        kind: "deferred",
        ledger,
        ...(reply ? { reply } : {}),
      },
      at: textOf(row, "occurred_at") ?? "",
    }
  }
  const row = ctx.db
    .prepare(
      `SELECT e.fields_json, e.confirmed_at, c.field, dt.occurred_at FROM extractions e
       JOIN extraction_field_confidence c ON c.extraction_id = e.id
       LEFT JOIN document_text dt ON dt.sha256 = e.doc_id
       WHERE e.id = ? ORDER BY c.confidence, c.field LIMIT 1`
    )
    .get(id)
  if (row === undefined) return "gone"
  if (row["confirmed_at"] !== null) return "settled"
  const field = String(row["field"])
  const fields: unknown = JSON.parse(String(row["fields_json"]))
  const entry = isRecord(fields) ? fields[field] : undefined
  const raw = isRecord(entry) ? entry["raw"] : undefined
  const label = `Confirm ${field.replace(/_/g, " ")}`
  return {
    line: {
      text: typeof raw === "string" ? `${label}: "${clip(raw)}"` : label,
      kind: "deferred",
      ledger,
    },
    at: textOf(row, "occurred_at") ?? "",
  }
}

/**
 * One entry per ledger row that triage sent to the digest since the window opened, highest score
 * first, then newest mail first. `eventIds` are every digest event read, to mark shown, including
 * those with no line; one whose ledger row is gone counts as skipped.
 */
function selectDeferred(
  ctx: Context,
  windowStart: string
): { entries: Deferred[]; eventIds: string[]; skipped: number } {
  const entries: Deferred[] = []
  const seen = new Set<string>()
  const eventIds: string[] = []
  let skipped = 0
  for (const event of listDigestEvents(ctx.db, new Date(windowStart))) {
    eventIds.push(event.id)
    if (seen.has(event.ref)) continue
    seen.add(event.ref)
    const match = REF.exec(event.ref)
    const id = match?.[2]
    const found =
      id === undefined
        ? "gone"
        : deferredLine(
            ctx,
            match?.[1] === "obl" ? "obligation" : "extraction",
            id
          )
    if (found === "gone") skipped += 1
    else if (found !== "settled") entries.push({ ...found, score: event.score })
  }
  entries.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at))
  return { entries, eventIds, skipped }
}

/** At most `max` lines: the last one, when there are more, counts the rest and links them. */
function capLines(
  items: readonly (BriefItemLine | BriefDeferredLine)[],
  max: number,
  deferred: boolean
): BriefLine[] {
  if (items.length <= max) return [...items]
  const collapsed = items.slice(max - 1)
  const replies = collapsed.every((item) => item.reply === true)
  const allDue = collapsed.every(
    (item) => item.kind === "overdue" || item.kind === "due"
  )
  const noun = replies
    ? collapsed.length === 1
      ? " reply"
      : " replies"
    : allDue
      ? " due soon"
      : ""
  return [
    ...items.slice(0, max - 1),
    {
      text: `${collapsed.length} more${noun}`,
      kind: "more",
      count: collapsed.length,
      ledger: { type: replies ? "replies" : "ledger" },
      ...(deferred ? { deferred } : {}),
    },
  ]
}

function build(db: DatabaseSync, now: Date, cfg: BriefConfig): Brief {
  const { date: forDate } = localParts(now, cfg.timezone)
  const stored = getBrief(db, forDate)
  if (stored !== undefined) return stored
  const windowEnd = now.toISOString()
  const previousEnd = latestWindowEnd(db)
  const windowStart =
    previousEnd !== undefined && previousEnd <= windowEnd
      ? previousEnd
      : new Date(now.getTime() - FIRST_WINDOW_MS).toISOString()
  const horizon = addDays(forDate, cfg.dueWithinDays)
  const ctx: Context = {
    db,
    today: forDate,
    timezone: cfg.timezone,
    nameOf: counterpartyReader(db),
  }
  const obligations = selectObligations(ctx, horizon, windowStart, windowEnd)
  const needsYou = selectNeedsYou(db, cfg.confirmThreshold)
  const deferred = selectDeferred(ctx, windowStart)
  const body = capLines(
    byRank([...obligations.lines, ...needsYou.lines]),
    cfg.maxLines,
    false
  )
  // A row the brief already shows is not listed again under deferred.
  const shown = new Set(
    body.flatMap((line) =>
      line.kind === "more" ? [] : [`${line.ledger.type}:${line.ledger.id}`]
    )
  )
  const lines: BriefLine[] = [
    ...body,
    ...capLines(
      deferred.entries
        .map((entry) => entry.line)
        .filter((line) => !shown.has(`${line.ledger.type}:${line.ledger.id}`)),
      cfg.maxDeferred,
      true
    ),
  ]
  const coverage = {
    ...windowCoverage(db, windowStart, windowEnd),
    skipped: obligations.skipped + needsYou.skipped + deferred.skipped,
  }
  const brief: Brief = {
    id: `brief-${forDate}`,
    forDate,
    generatedAt: windowEnd,
    windowStart,
    windowEnd,
    lines,
    coverage,
    coverageLine: coverageLine(coverage, lines.length > 0),
  }
  // The brief row and the shown marks land together, so a digest event is listed exactly once.
  db.exec("SAVEPOINT brief_write")
  try {
    insertBrief(db, brief)
    markShownInBrief(db, deferred.eventIds, now)
    db.exec("RELEASE brief_write")
  } catch (error) {
    db.exec("ROLLBACK TO brief_write")
    db.exec("RELEASE brief_write")
    throw error
  }
  return brief
}

/**
 * Builds and stores the brief for the local date of `now`, or returns the one already stored for
 * that date. Reads the ledger only: no model call, no network. Runs on the connection's write
 * queue, so a crash leaves either the whole row or none.
 */
export async function generateBrief(
  db: DatabaseSync,
  now: Date,
  cfg: BriefConfig
): Promise<Brief> {
  validate(cfg)
  return await writeQueueFor(db).run(() => build(db, now, cfg))
}
