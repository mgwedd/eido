import { createHash, createHmac, randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type {
  AccessArea,
  GateAssistantChanges,
  GateAssistantChangesWindow,
} from "@eido/schemas"

// What the gate remembers for `changes_since` between two calls (#1477): where each bookmark
// stopped, and which items a party was given. A token and an item's id are kept only as hashes,
// and what an item said only as a keyed one, so the database tells nothing of either.

/** The areas core keeps a list of changes for. */
export type FeedArea = GateAssistantChanges["areas"][number]["area"]

/**
 * Items of an area whose date the party is not shown, by their name, with where each stands in core's
 * list. They wait until the rest of the area was given: on a page with those that changed around them,
 * their place would tell it. With `all`, the rest was, and it is their turn.
 */
export type Held = { places: Readonly<Record<string, number>>; all?: true }

/** A place in core's list of changes for one area. */
export type Place = {
  after: number
  window?: GateAssistantChangesWindow
  held?: Held
}

/** What one list the gate reads itself held at a read: the digest of each item, by its ref. */
export type Seen = {
  digests: Readonly<Record<string, string>>
  /** When it was read, and up to when it looked ahead. */
  at: number
  until: number
  /** When an item was there last, for each that no read could find or miss since. */
  since?: Readonly<Record<string, number>>
}

export type BookmarkState = {
  /** Core's list of changes the places are in. */
  feed?: string
  places: Partial<Record<FeedArea, Place>>
  calendar?: Seen
  reminders?: Seen
}

/** Bookmarks kept for each party. */
export const BOOKMARKS_KEPT = 20
/** How long it is known that a party was given an item. */
export const SHOWN_DAYS = 90
const DAY_MS = 86_400_000

const hashOf = (token: string): string =>
  createHash("sha256").update(token).digest("hex")

const timeOf = (ms: number): string => new Date(ms).toISOString()

export type ItemRefs = {
  /** A name for one item that is the same in every answer and does not hold its id. */
  ref: (area: AccessArea, id: string) => string
  /** Tells whether an item reads as it did, for the hash of what it said. */
  digest: (ref: string, view: unknown) => string
}

/** The names of one party's items. Another party gets other names for the same ones. */
export function itemRefs(db: DatabaseSync, party: string): ItemRefs {
  db.prepare(
    "INSERT OR IGNORE INTO assistant_change_key (id, key) VALUES (1, ?)"
  ).run(randomBytes(32))
  const key = db
    .prepare("SELECT key FROM assistant_change_key WHERE id = 1")
    .get()?.["key"]
  if (!(key instanceof Uint8Array)) throw new Error("no key for item names")
  const keyed = (value: unknown): string =>
    createHmac("sha256", key)
      .update(JSON.stringify(value))
      .digest()
      .subarray(0, 16)
      .toString("base64url")
  return {
    ref: (area, id) => keyed(["ref", party, area, id]),
    digest: (ref, view) => keyed(["view", ref, view]),
  }
}

/** Where a party's bookmark stopped; undefined for one it was never given, or that is too old. */
export function readBookmark(
  db: DatabaseSync,
  party: string,
  token: string
): BookmarkState | undefined {
  const row = db
    .prepare(
      "SELECT state_json FROM assistant_bookmarks WHERE token_hash = ? AND party = ?"
    )
    .get(hashOf(token), party)
  // The gate wrote it (`keepBookmark`).
  return row === undefined
    ? undefined
    : (JSON.parse(String(row["state_json"])) as BookmarkState)
}

/**
 * Stores where an answer stopped and returns the bookmark for it. The one it was asked with counts
 * as new again: a client whose answers are lost sends it over and over, and must not lose it.
 */
export function keepBookmark(
  db: DatabaseSync,
  party: string,
  state: BookmarkState,
  now: number,
  usedToken?: string
): string {
  const token = randomBytes(32).toString("base64url")
  if (usedToken !== undefined)
    db.prepare(
      "UPDATE assistant_bookmarks SET created_at = ? WHERE token_hash = ? AND party = ?"
    ).run(timeOf(now), hashOf(usedToken), party)
  db.prepare(
    "INSERT INTO assistant_bookmarks (token_hash, party, state_json, created_at) VALUES (?, ?, ?, ?)"
  ).run(hashOf(token), party, JSON.stringify(state), timeOf(now))
  db.prepare(
    `DELETE FROM assistant_bookmarks WHERE party = ? AND token_hash NOT IN (
       SELECT token_hash FROM assistant_bookmarks WHERE party = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?)`
  ).run(party, party, BOOKMARKS_KEPT)
  return token
}

/**
 * Whether the party was given this item under these rules, so it may be told that it is gone. Under
 * others it may be closed by now, and what is gone has nothing left to decide that by.
 */
export function wasShown(
  db: DatabaseSync,
  party: string,
  ref: string,
  rules: string
): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM assistant_shown WHERE party = ? AND ref = ? AND rules_hash = ?"
      )
      .get(party, ref, rules) !== undefined
  )
}

/** Records what the party was given under which rules, and what they have closed to it since. */
export function keepShown(
  db: DatabaseSync,
  party: string,
  {
    rules,
    shown,
    same,
    closed,
  }: {
    rules: string
    shown: Iterable<string>
    /** What it reads as it did, if it was given it. */
    same: Iterable<string>
    closed: Iterable<string>
  },
  now: number
): void {
  const forget = db.prepare(
    "DELETE FROM assistant_shown WHERE party = ? AND ref = ?"
  )
  for (const ref of closed) forget.run(party, ref)
  const still = db.prepare(
    "UPDATE assistant_shown SET rules_hash = ?, shown_at = ? WHERE party = ? AND ref = ?"
  )
  for (const ref of same) still.run(rules, timeOf(now), party, ref)
  const keep = db.prepare(
    "INSERT OR REPLACE INTO assistant_shown (party, ref, rules_hash, shown_at) VALUES (?, ?, ?, ?)"
  )
  for (const ref of shown) keep.run(party, ref, rules, timeOf(now))
  db.prepare("DELETE FROM assistant_shown WHERE shown_at < ?").run(
    timeOf(now - SHOWN_DAYS * DAY_MS)
  )
}
