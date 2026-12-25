import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantChanges } from "@eido/schemas"
import type { AccessUnit, UnitRef } from "./units"

// Reads the list of changed items that the index's triggers keep (migration v29, #1477). A key
// names an item for good, whatever version of it is stored.

export type ChangeArea = GateAssistantChanges["areas"][number]["area"]

export interface ChangeRow {
  seq: number
  key: string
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

/**
 * Gives the list another name. For when a caller has seen more of it than there is: the database is
 * an older copy, and its numbers will be used again for other changes.
 */
export function renewFeed(db: DatabaseSync): string {
  const id = randomUUID()
  db.prepare("UPDATE change_feed SET feed_id = ?").run(id)
  return id
}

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
const DATED: Readonly<Record<ChangeArea, { join: string; date: string }>> = {
  email: {
    join: `LEFT JOIN documents d ON d.sha256 = c.key
      LEFT JOIN document_text t ON t.sha256 = c.key`,
    date: "COALESCE(t.occurred_at, d.ingested_at)",
  },
  docs: {
    join: `LEFT JOIN documents v ON v.sha256 = c.key
      LEFT JOIN document_heads h ON h.source = v.source AND h.source_ref = v.source_ref
      LEFT JOIN documents d ON d.sha256 = h.sha256
      LEFT JOIN document_text t ON t.sha256 = h.sha256`,
    date: "COALESCE(t.occurred_at, d.ingested_at)",
  },
  texts: { join: "", date: `substr(c.key, 1, ${String(DAY)})` },
  money: {
    join: "LEFT JOIN transactions x ON x.id = c.key",
    date: "x.posted_at",
  },
  todos: { join: "", date: "NULL" },
}

/**
 * The next changes of an area after `after`, up to `last`. Those up to `window.upTo` from a day
 * before `window.since` are left out; the caller checks the time. One with no date stays in.
 */
export function changesAfter(
  db: DatabaseSync,
  area: ChangeArea,
  after: number,
  last: number,
  limit: number,
  window?: { upTo: number; since: string }
): ChangeRow[] {
  const { join, date } = DATED[area]
  // The + keeps SQLite on the numbers: they are the order, and the limit ends the search.
  return db
    .prepare(
      `SELECT c.seq, c.key FROM item_changes c ${window === undefined ? "" : join}
       WHERE +c.area = ? AND c.seq > ? AND c.seq <= ?
         ${window === undefined ? "" : `AND (c.seq > ? OR ${date} IS NULL OR substr(${date}, 1, ${String(DAY)}) >= ?)`}
       ORDER BY c.seq LIMIT ?`
    )
    .all(
      area,
      after,
      last,
      ...(window === undefined
        ? []
        : [window.upTo, window.since.slice(0, DAY)]),
      limit
    )
    .map((row) => ({ seq: Number(row["seq"]), key: String(row["key"]) }))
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
 * Nobody waits for the item any more. When it became ready, it counts as changed once more, so a
 * caller that had it before gets it again.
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
  if (ready && Number(changes) > 0)
    db.prepare("INSERT INTO item_changes (area, key) VALUES (?, ?)").run(
      area,
      key
    )
}
