import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantChanges } from "@eido/schemas"
import type { AccessUnit, UnitRef } from "./units"

// Reads the list of changed items that the index's triggers keep (migration v29, #1477). A key
// names an item for good, whatever version of it is stored.

export type ChangeArea = GateAssistantChanges["areas"][number]["area"]

export interface ChangeRow {
  seq: number
  key: string
  /** It is no news, so it counts only when it is recent. */
  old: boolean
  /** It was no news when it was given, and is listed again for what was made of it since. */
  again: boolean
}

/**
 * The changes that are no news: up to `upTo`, and up to a place of its own for each source, by the
 * name its documents have. Of those, only items from `since` on count.
 */
export interface Backlog {
  since: string
  upTo: number
  sources: readonly { source: string; upTo: number }[]
}

/** How much of a time is its day. */
const DAY = 10

/** The key of a unit, as the triggers write it. */
export function keyOf(unit: Pick<AccessUnit, "id" | "ref">): string {
  const { ref } = unit
  if (ref.kind === "texts") return `${ref.day} ${ref.chat}`
  return ref.kind === "transaction" ? ref.transaction : unit.id
}

/** The name of this list. Another list, such as that of a database made anew, has another. */
export const feedId = (db: DatabaseSync): string =>
  String(db.prepare("SELECT feed_id FROM change_feed").get()?.["feed_id"])

/** The last change there was, or 0. Its row may be gone, and its number is not used again. */
export const lastChange = (db: DatabaseSync): number =>
  Number(
    db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'item_changes'")
      .get()?.["seq"] ?? 0
  )

/**
 * Forgets the days of texts before `day` with nothing left of them. Such a row still names the chat,
 * and by then nobody who was given that day has to be told that it is gone.
 */
export function forgetGoneDays(db: DatabaseSync, day: string): void {
  db.prepare(
    `DELETE FROM item_changes WHERE area = 'texts' AND key < ? AND NOT EXISTS (
       SELECT 1 FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
       WHERE f.chat = substr(key, ${String(DAY + 2)})
         AND substr(t.occurred_at, 1, ${String(DAY)}) = substr(key, 1, ${String(DAY)})
     )`
  ).run(day)
}

/** How to tell the date of an item from its key, to pass over old ones without reading them. */
const DATED: Readonly<
  Record<ChangeArea, { join: string; date: string; source?: string }>
> = {
  email: {
    join: `LEFT JOIN documents d ON d.sha256 = c.key
      LEFT JOIN document_text t ON t.sha256 = c.key`,
    date: "COALESCE(t.occurred_at, d.ingested_at)",
    source: "d.source",
  },
  docs: {
    join: `LEFT JOIN documents v ON v.sha256 = c.key
      LEFT JOIN document_heads h ON h.source = v.source AND h.source_ref = v.source_ref
      LEFT JOIN documents d ON d.sha256 = h.sha256
      LEFT JOIN document_text t ON t.sha256 = h.sha256`,
    date: "COALESCE(t.occurred_at, d.ingested_at)",
    source: "v.source",
  },
  texts: { join: "", date: `substr(c.key, 1, ${String(DAY)})` },
  money: {
    join: "LEFT JOIN transactions x ON x.id = c.key",
    date: "x.posted_at",
  },
  todos: { join: "", date: "NULL" },
}

/**
 * The next changes of an area after `after`, up to `last`. Those of the backlog from a day before
 * its `since` are left out; the caller checks the time. One with no date stays in. Where all items
 * of an area are from one source, the place of that source counts for all of them.
 */
export function changesAfter(
  db: DatabaseSync,
  area: ChangeArea,
  after: number,
  last: number,
  limit: number,
  backlog?: Backlog
): ChangeRow[] {
  const { join, date, source } = DATED[area]
  const { upTo = 0, since = "", sources = [] } = backlog ?? {}
  const places = source === undefined ? [] : sources
  const whole = Math.max(
    upTo,
    ...(source === undefined ? sources.map((one) => one.upTo) : [])
  )
  const old = `c.seq <= max(?, ${
    places.length === 0
      ? "0"
      : `CASE ${String(source)} ${places.map(() => "WHEN ? THEN ?").join(" ")} ELSE 0 END`
  })`
  const bounds = [whole, ...places.flatMap((one) => [one.source, one.upTo])]
  // The + keeps SQLite on the numbers: they are the order, and the limit ends the search.
  return db
    .prepare(
      `SELECT c.seq, c.key, c.backlog, ${old} AS old
       FROM item_changes c ${backlog === undefined ? "" : join}
       WHERE +c.area = ? AND c.seq > ? AND c.seq <= ?
         ${backlog === undefined ? "" : `AND (NOT ${old} OR ${date} IS NULL OR substr(${date}, 1, ${String(DAY)}) >= ?)`}
       ORDER BY c.seq LIMIT ?`
    )
    .all(
      ...bounds,
      area,
      after,
      last,
      ...(backlog === undefined ? [] : [...bounds, since.slice(0, DAY)]),
      limit
    )
    .map((row) => ({
      seq: Number(row["seq"]),
      key: String(row["key"]),
      old: row["old"] === 1,
      again: row["backlog"] === 1,
    }))
}

/** Where the item is now, or undefined when it is gone. */
export function placeOf(
  db: DatabaseSync,
  area: Exclude<ChangeArea, "todos">,
  key: string
): UnitRef | undefined {
  if (area === "texts") {
    const [day, chat] = [key.slice(0, DAY), key.slice(DAY + 1)]
    const left = db
      .prepare(
        `SELECT 1 FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
         WHERE f.chat = ? AND substr(t.occurred_at, 1, ${String(DAY)}) = ? LIMIT 1`
      )
      .get(chat, day)
    return left === undefined ? undefined : { kind: "texts", chat, day }
  }
  if (area === "money")
    return db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(key) ===
      undefined
      ? undefined
      : { kind: "transaction", transaction: key }
  // Mail has no head: every stored version is live, and the newest one stands for the item.
  const row = db
    .prepare(
      area === "docs"
        ? `SELECT h.sha256 FROM documents v
           JOIN document_heads h ON h.source = v.source AND h.source_ref = v.source_ref
           WHERE v.sha256 = ? AND h.sha256 IS NOT NULL`
        : `SELECT d.sha256 FROM documents v
           JOIN documents d ON d.source_ref = v.source_ref AND d.source = v.source
           WHERE v.sha256 = ? ORDER BY d.rowid DESC LIMIT 1`
    )
    .get(key)
  return row === undefined
    ? undefined
    : { kind: "document", sha256: String(row["sha256"]) }
}

/** The to-do as Things last gave it, or undefined once it is gone. */
export function todoNow(db: DatabaseSync, id: string): unknown {
  const row = db
    .prepare(
      "SELECT item_json FROM things_todo_now WHERE todo_id = ? AND gone = 0"
    )
    .get(id)
  return row === undefined ? undefined : JSON.parse(String(row["item_json"]))
}

/**
 * Notes that a caller was given the item before the model was done with it. `backlog` when it was
 * no news to them; it is news once it was that to anyone.
 */
export function awaitItem(
  db: DatabaseSync,
  area: ChangeArea,
  key: string,
  backlog = false
): void {
  db.prepare(
    `INSERT INTO changes_awaited (area, key, backlog) VALUES (?, ?, ?)
     ON CONFLICT DO UPDATE SET backlog = min(backlog, excluded.backlog)`
  ).run(area, key, backlog ? 1 : 0)
}

export function awaitedItems(
  db: DatabaseSync
): { area: Exclude<ChangeArea, "todos">; key: string }[] {
  return db
    .prepare("SELECT area, key FROM changes_awaited ORDER BY rowid")
    .all()
    .flatMap((row) => {
      const area = String(row["area"])
      return area === "email" ||
        area === "texts" ||
        area === "money" ||
        area === "docs"
        ? [{ area, key: String(row["key"]) }]
        : []
    })
}

/**
 * Nobody waits for the item any more. When it became ready, it counts as changed once more, so a
 * caller that had it before gets it again.
 */
export function settleItem(
  db: DatabaseSync,
  area: ChangeArea,
  key: string,
  ready: boolean
): void {
  const awaited = db
    .prepare(
      "DELETE FROM changes_awaited WHERE area = ? AND key = ? RETURNING backlog"
    )
    .get(area, key)
  if (ready && awaited !== undefined)
    db.prepare(
      "INSERT INTO item_changes (area, key, backlog) VALUES (?, ?, ?)"
    ).run(area, key, Number(awaited["backlog"]))
}
