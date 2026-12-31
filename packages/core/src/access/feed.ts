import type { DatabaseSync } from "node:sqlite"
import type { AccessArea, GateAssistantChanges } from "@eido/schemas"
import type { AccessUnit, UnitRef } from "./units"

// Reads the list of changed items that the index's triggers keep (migration v29, #1477). A key
// names an item for good, whatever version of it is stored.

export type ChangeArea = GateAssistantChanges["areas"][number]["area"]

/** An area that `changes_since` follows: nothing tells of a calendar entry or a memory that changed. */
export const isFollowed = (area: AccessArea): area is ChangeArea =>
  area !== "calendar" && area !== "memories"

export interface ChangeRow {
  seq: number
  key: string
  /** It is in the backlog, so it counts only when it is recent. */
  backlog: boolean
}

/**
 * What is no news: items that last changed up to `upTo`, or up to a place of its own for each
 * source, by the name its documents have. Of those, only the ones from `since` on count.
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

/** Says of what an area got since the change `after` that it was there before, so it is no news. */
export function markOld(
  db: DatabaseSync,
  area: ChangeArea,
  after: number
): void {
  db.prepare(
    "UPDATE item_changes SET changed_at = 0 WHERE area = ? AND seq > ?"
  ).run(area, after)
}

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
 * of an area are from one source, the place of that source counts for all of them. With `only`, just
 * the ones at those places.
 */
export function changesAfter(
  db: DatabaseSync,
  area: ChangeArea,
  after: number,
  last: number,
  limit: number,
  backlog?: Backlog,
  only?: readonly number[]
): ChangeRow[] {
  const { join, date, source } = DATED[area]
  const { upTo = 0, since = "", sources = [] } = backlog ?? {}
  const places = source === undefined ? [] : sources
  const whole = Math.max(
    upTo,
    ...(source === undefined ? sources.map((one) => one.upTo) : [])
  )
  // One that is listed again for what was made of it since did not change then.
  const old = `COALESCE(c.changed_at, c.seq) <= max(?, ${
    places.length === 0
      ? "0"
      : `CASE ${String(source)} ${places.map(() => "WHEN ? THEN ?").join(" ")} ELSE 0 END`
  })`
  const bounds = [whole, ...places.flatMap((one) => [one.source, one.upTo])]
  // The + keeps SQLite on the numbers: they are the order, and the limit ends the search.
  return db
    .prepare(
      `SELECT c.seq, c.key, ${old} AS backlog
       FROM item_changes c ${backlog === undefined ? "" : join}
       WHERE +c.area = ? AND c.seq > ? AND c.seq <= ?
         ${only === undefined ? "" : `AND c.seq IN (${only.map(() => "?").join(", ")})`}
         ${backlog === undefined ? "" : `AND (NOT ${old} OR ${date} IS NULL OR substr(${date}, 1, ${String(DAY)}) >= ?)`}
       ORDER BY c.seq LIMIT ?`
    )
    .all(
      ...bounds,
      area,
      after,
      last,
      ...(only ?? []),
      ...(backlog === undefined ? [] : [...bounds, since.slice(0, DAY)]),
      limit
    )
    .map((row) => ({
      seq: Number(row["seq"]),
      key: String(row["key"]),
      backlog: row["backlog"] === 1,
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

/** Notes that a caller was given the item before the model was done with it. */
export function awaitItem(
  db: DatabaseSync,
  area: ChangeArea,
  key: string
): void {
  db.prepare(
    "INSERT OR IGNORE INTO changes_awaited (area, key) VALUES (?, ?)"
  ).run(area, key)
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
 * Nobody waits for the item any more. When it became ready, it is listed once more, so a caller
 * that had it before gets it again. When it last changed stays as it was: to one who began after
 * that, it is still no news.
 */
export function settleItem(
  db: DatabaseSync,
  area: ChangeArea,
  key: string,
  ready: boolean
): void {
  const { changes } = db
    .prepare("DELETE FROM changes_awaited WHERE area = ? AND key = ?")
    .run(area, key)
  if (!ready || Number(changes) === 0) return
  const row = db
    .prepare(
      "SELECT COALESCE(changed_at, seq) AS changed_at FROM item_changes WHERE area = ? AND key = ?"
    )
    .get(area, key)
  db.prepare(
    "INSERT INTO item_changes (area, key, changed_at) VALUES (?, ?, ?)"
  ).run(area, key, row === undefined ? null : Number(row["changed_at"]))
}
