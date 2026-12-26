import type { DatabaseSync, StatementSync } from "node:sqlite"
import type { GateMailSortStatus } from "@eido/schemas"
import { parse } from "../execution-record"
import { dropLists } from "./lists"
import type { SortBefore, SortSkip } from "./types"

// What the control database remembers of a batch: one row for the run, and one for each message it
// has reached. A message is named by its place on the signed list and by nothing else here, so
// nobody who can write these rows can add a message to a batch. A message with no row was not
// reached: it waits while the run goes on, and was `stopped` once the run ended.

export type RunRow = {
  phase: "run" | "ended" | "undo"
  /** The gate process that works on it; another one that still thinks it does stops at once. */
  runner: string
  paused: boolean
  stop: boolean
  /** The groups an undo was asked for, one bit each. */
  undoGroups: number
  startedAt: string
  endedAt: string | null
  /** The counts, kept when the message rows were dropped. */
  counts: GroupCounts[] | null
}

const ITEM_STATES = [
  "claimed",
  "done",
  "skipped",
  // On its way out of the inbox and back, to take a label off (`SortUndoItem.aside`).
  "undo_aside",
  "undone",
  "undo_skipped",
] as const
export type ItemState = (typeof ITEM_STATES)[number]

export type SkipReason = GateMailSortStatus["skipped"][number]["reason"]

export type GroupCounts = {
  /** Changed by the run, whether or not it was undone since. */
  done: number
  undone: number
  /** Changed, in full or in part, and not undone yet, so an undo has something to do. */
  open: number
  /**
   * Skipped with a part of the change on them, by what that is: the label, or else the read mark
   * alone. The mailbox took that part and refused the rest.
   */
  partly: { labelled: number; read: number }
  skipped: Partial<Record<SkipReason, number>>
}

const noCounts = (): GroupCounts => ({
  done: 0,
  undone: 0,
  open: 0,
  partly: { labelled: 0, read: 0 },
  skipped: {},
})

const REASONS: readonly SkipReason[] = [
  "gone",
  "moved",
  "sender_changed",
  "starred",
  "refused",
  "stopped",
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0

function storedCounts(json: string): GroupCounts[] {
  let value: unknown
  try {
    value = parse(json)
  } catch {
    // Only the numbers of a batch long past are lost.
    return []
  }
  return (Array.isArray(value) ? value : []).filter(isRecord).map((group) => {
    const skipped = isRecord(group["skipped"]) ? group["skipped"] : {}
    const partly = isRecord(group["partly"]) ? group["partly"] : {}
    return {
      done: count(group["done"]),
      undone: count(group["undone"]),
      open: 0,
      partly: {
        labelled: count(partly["labelled"]),
        read: count(partly["read"]),
      },
      skipped: Object.fromEntries(
        REASONS.map(
          (reason) => [reason, count(skipped[reason])] as const
        ).filter(([, n]) => n > 0)
      ),
    }
  })
}

export function readRun(db: DatabaseSync, id: string): RunRow | undefined {
  const row = db
    .prepare("SELECT * FROM mail_sort_runs WHERE intent_id = ?")
    .get(id)
  if (row === undefined) return undefined
  const phase = row["phase"]
  return {
    phase: phase === "run" || phase === "undo" ? phase : "ended",
    runner: String(row["runner"]),
    paused: row["paused"] === 1,
    stop: row["stop"] === 1,
    undoGroups: Number(row["undo_groups"]),
    startedAt: String(row["started_at"]),
    endedAt: typeof row["ended_at"] === "string" ? row["ended_at"] : null,
    counts:
      typeof row["counts_json"] === "string"
        ? storedCounts(row["counts_json"])
        : null,
  }
}

/**
 * Whether a batch is running, paused or being undone. The gate finishes those by itself, so the
 * owner is not asked what became of one, nor offered to run it again.
 */
export function sortActive(db: DatabaseSync, id: string): boolean {
  const run = readRun(db, id)
  return run !== undefined && run.phase !== "ended"
}

/** What Undo needs of one message; undefined when the row does not hold it. */
export function parseBefore(value: unknown): SortBefore | undefined {
  if (typeof value !== "string") return undefined
  let before: unknown
  try {
    before = parse(value)
  } catch {
    return undefined
  }
  if (!isRecord(before)) return undefined
  const { unread, labelled, left, filed } = before
  return typeof unread === "boolean" &&
    typeof labelled === "boolean" &&
    typeof left === "boolean" &&
    (filed === undefined || typeof filed === "boolean")
    ? { unread, labelled, left, ...(filed === undefined ? {} : { filed }) }
    : undefined
}

type Item = {
  state: ItemState
  before: SortBefore | undefined
  /** Skipped with a part of the change on it, which Undo takes off. */
  partly: boolean
}

/** The rows of the places `from` to `to` (left out), by place. */
export function itemRows(
  db: DatabaseSync,
  id: string,
  from: number,
  to: number
): Map<number, Item> {
  const rows = new Map<number, Item>()
  for (const row of db
    .prepare(
      "SELECT n, state, before_json FROM mail_sort_items WHERE intent_id = ? AND n >= ? AND n < ?"
    )
    .all(id, from, to)) {
    const state = ITEM_STATES.find((known) => known === row["state"])
    // The column's own CHECK allows nothing else.
    if (state === undefined) throw new Error("stored mail state is unknown")
    rows.set(Number(row["n"]), {
      state,
      before: parseBefore(row["before_json"]),
      partly: state === "skipped" && row["before_json"] !== null,
    })
  }
  return rows
}

// Written once or twice for every message, so it is not compiled anew each time.
const itemWrites = new WeakMap<DatabaseSync, StatementSync>()

function itemWrite(db: DatabaseSync): StatementSync {
  const known = itemWrites.get(db)
  if (known !== undefined) return known
  const statement = db.prepare(
    `INSERT INTO mail_sort_items (intent_id, n, state, reason, before_json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (intent_id, n) DO UPDATE SET state = excluded.state, reason = excluded.reason,
       before_json = excluded.before_json`
  )
  itemWrites.set(db, statement)
  return statement
}

export function writeItem(
  db: DatabaseSync,
  id: string,
  n: number,
  state: ItemState,
  before?: SortBefore,
  reason?: SortSkip
): void {
  itemWrite(db).run(
    id,
    n,
    state,
    reason ?? null,
    before === undefined ? null : JSON.stringify(before)
  )
}

/** Counts every message whose change was begun and not confirmed as changed. */
export function settleClaimed(db: DatabaseSync, id: string): void {
  db.prepare(
    "UPDATE mail_sort_items SET state = 'done' WHERE intent_id = ? AND state = 'claimed'"
  ).run(id)
}

export function hasItems(
  db: DatabaseSync,
  id: string,
  state: ItemState
): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM mail_sort_items WHERE intent_id = ? AND state = ? LIMIT 1"
      )
      .get(id, state) !== undefined
  )
}

/** The counts of each group, from the rows of its places. `ended`: what has no row was stopped. */
export function countGroups(
  db: DatabaseSync,
  id: string,
  sizes: readonly number[],
  ended: boolean
): GroupCounts[] {
  const statement = db.prepare(
    `SELECT state, reason, COUNT(*) AS total, COUNT(before_json) AS kept,
       TOTAL(CASE WHEN json_valid(before_json)
                  THEN json_extract(before_json, '$.labelled') END) AS labelled
     FROM mail_sort_items
     WHERE intent_id = ? AND n >= ? AND n < ? GROUP BY state, reason`
  )
  let from = 0
  return sizes.map((size) => {
    const group = noCounts()
    let left = size
    for (const row of statement.all(id, from, from + size)) {
      const total = Number(row["total"])
      const state = row["state"]
      left -= total
      if (state === "claimed") continue
      if (state !== "skipped") group.done += total
      if (state === "undone") group.undone += total
      if (state === "done" || state === "undo_aside") group.open += total
      if (state === "skipped") {
        const kept = Number(row["kept"])
        const labelled = Number(row["labelled"])
        group.open += kept
        group.partly.labelled += labelled
        group.partly.read += kept - labelled
      }
      if (state === "skipped" || state === "undo_skipped") {
        const reason =
          REASONS.find((known) => known === row["reason"]) ?? "refused"
        group.skipped[reason] = (group.skipped[reason] ?? 0) + total
      }
    }
    if (ended && left > 0) group.skipped.stopped = left
    from += size
    return group
  })
}

export function sumCounts(groups: readonly GroupCounts[]): GroupCounts {
  const sum = noCounts()
  for (const group of groups) {
    sum.done += group.done
    sum.undone += group.undone
    sum.open += group.open
    sum.partly.labelled += group.partly.labelled
    sum.partly.read += group.partly.read
    for (const reason of REASONS) {
      const more = group.skipped[reason]
      if (more !== undefined)
        sum.skipped[reason] = (sum.skipped[reason] ?? 0) + more
    }
  }
  return sum
}

const DAY_MS = 24 * 60 * 60 * 1000
/** How long a finished batch can be undone, and its list and message rows are kept. */
export const UNDO_MS = 30 * DAY_MS

export const undoUntil = (endedAt: string): Date =>
  new Date(Date.parse(endedAt) + UNDO_MS)

/** The groups of a batch an undo could still do something for, and until when. */
export function undoOffer(
  run: RunRow,
  counts: GroupCounts,
  now: Date
): string | null {
  if (run.phase !== "ended" || run.endedAt === null || run.counts !== null)
    return null
  const until = undoUntil(run.endedAt)
  return counts.open > 0 && until > now ? until.toISOString() : null
}

/**
 * Drops what is no longer needed: the message rows of a batch that ended 30 days ago (its counts
 * stay), and after a day each list that no batch needs.
 */
export function prune(
  db: DatabaseSync,
  sizes: (id: string) => readonly number[],
  now: Date
): void {
  const old = db
    .prepare(
      "SELECT intent_id FROM mail_sort_runs WHERE phase = 'ended' AND counts_json IS NULL AND ended_at <= ?"
    )
    .all(new Date(now.getTime() - UNDO_MS).toISOString())
  for (const row of old) {
    const id = String(row["intent_id"])
    const counts = countGroups(db, id, sizes(id), true)
    db.prepare(
      "UPDATE mail_sort_runs SET counts_json = ? WHERE intent_id = ?"
    ).run(JSON.stringify(counts), id)
    db.prepare("DELETE FROM mail_sort_items WHERE intent_id = ?").run(id)
  }
  dropLists(db, new Date(now.getTime() - DAY_MS))
}
