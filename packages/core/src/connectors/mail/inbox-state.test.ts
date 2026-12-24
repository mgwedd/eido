import type { DatabaseSync } from "node:sqlite"
import { beforeEach, expect, test } from "vitest"
import { openDataDb } from "../../ledger/db"
import { refreshInboxState } from "./inbox-state"

const NOW = new Date("2026-10-20T12:00:00.000Z")
const LATER = new Date("2026-10-20T13:00:00.000Z")

let db: DatabaseSync

beforeEach(() => {
  db = openDataDb(":memory:")
})

const states = (): unknown[] =>
  db
    .prepare(
      "SELECT source, mailbox_id, source_ref, unread FROM mail_inbox_state ORDER BY mailbox_id, source_ref"
    )
    .all()
    .map((row) => Object.values(row))
const reads = (): unknown[] =>
  db
    .prepare(
      "SELECT source, mailbox_id, since, read_at FROM mail_inbox_reads ORDER BY mailbox_id"
    )
    .all()
    .map((row) => Object.values(row))

const refresh = (
  accountRef: string,
  since: string,
  unread: [string, boolean][],
  now: Date
): Promise<void> =>
  refreshInboxState(
    db,
    "gmail",
    accountRef,
    () => Promise.resolve({ since, unread: new Map(unread) }),
    now
  )

test("a read replaces its own account's rows and no other's", async () => {
  await refresh(
    " Owner@Example.invalid ",
    "2026-09-19",
    [
      ["a", true],
      ["b", false],
    ],
    NOW
  )
  await refresh("second@example.invalid", "2026-09-19", [["c", true]], NOW)
  await refresh("owner@example.invalid", "2026-10-01", [["b", true]], LATER)
  expect(states()).toEqual([
    ["gmail", "owner@example.invalid", "b", 1],
    ["gmail", "second@example.invalid", "c", 1],
  ])
  expect(reads()).toEqual([
    ["gmail", "owner@example.invalid", "2026-10-01", LATER.toISOString()],
    ["gmail", "second@example.invalid", "2026-09-19", NOW.toISOString()],
  ])
})

test("a store that fails half way keeps the previous state", async () => {
  await refresh("owner@example.invalid", "2026-09-19", [["a", true]], NOW)
  db.exec(
    `CREATE TRIGGER refuse BEFORE UPDATE ON mail_inbox_reads
     BEGIN SELECT RAISE(ABORT, 'refused'); END`
  )
  await refresh("owner@example.invalid", "2026-10-01", [["b", false]], LATER)
  expect(states()).toEqual([["gmail", "owner@example.invalid", "a", 1]])
  expect(reads()).toEqual([
    ["gmail", "owner@example.invalid", "2026-09-19", NOW.toISOString()],
  ])
  // The transaction was closed: the next one can start.
  db.exec("DROP TRIGGER refuse")
  await refresh("owner@example.invalid", "2026-10-01", [["b", false]], LATER)
  expect(states()).toEqual([["gmail", "owner@example.invalid", "b", 0]])
})
