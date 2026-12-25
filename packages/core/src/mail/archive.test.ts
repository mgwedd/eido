import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test } from "vitest"
import { ledgerFixture, sha } from "../ledger/ledger.test-support"
import { archiveBatch, archiveBatches, archiveIdsHash } from "./archive"
import { letters, ME, SECOND } from "./mail.test-support"
import type { Letter } from "./mail.test-support"

const NEWS = "news@example.invalid"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => db.close())

const store = (...list: Letter[]): void => letters(db, entityId, list)
const ids = (address: string): string[] =>
  archiveBatch(db, address).messages.map(({ messageId }) => messageId)

test("names only this sender's mail that is in the Gmail inbox, newest first", () => {
  store(
    { id: "old", from: NEWS, inbox: "read", day: "2020-01-01" },
    { id: "new", from: "News@Example.invalid", inbox: "unread" },
    { id: "gone", from: NEWS },
    { id: "proton", from: NEWS, source: "proton", inbox: "read" },
    { id: "other", from: "ada@example.invalid", inbox: "read" },
    // Sent to the sender, not by it.
    { id: "to-it", from: ME, to: [NEWS], inbox: "read" }
  )
  expect(archiveBatch(db, ` ${NEWS.toUpperCase()}`)).toEqual({
    messages: [
      { messageId: "new", sha256: sha("new") },
      { messageId: "old", sha256: sha("old") },
    ],
    left: 0,
  })
  const batches = archiveBatches(db, [
    NEWS,
    NEWS,
    "Ada@example.invalid",
    "nobody@example.invalid",
  ])
  expect(batches).toEqual(
    new Map([
      [NEWS, archiveBatch(db, NEWS)],
      [
        "ada@example.invalid",
        { messages: [{ messageId: "other", sha256: sha("other") }], left: 0 },
      ],
    ])
  )
})

test("a sender with Proton mail only has nothing to archive", () => {
  store({ id: "p", from: NEWS, source: "proton", inbox: "read" })
  expect(archiveBatch(db, NEWS)).toEqual({ messages: [], left: 0 })
  expect(archiveBatches(db, [NEWS])).toEqual(new Map())
})

test("covers the 50 newest and counts the rest", () => {
  store(
    { id: "oldest", from: NEWS, inbox: "read", day: "2020-01-01" },
    ...Array.from({ length: 50 }, (_, index) => ({
      id: `n-${String(index)}`,
      from: NEWS,
      inbox: "read" as const,
    }))
  )
  const { messages, left } = archiveBatch(db, NEWS)
  expect(messages).toHaveLength(50)
  expect(messages.map(({ messageId }) => messageId)).not.toContain("oldest")
  expect(left).toBe(1)
})

test("one archive holds the mail of one account, the one with the newest", () => {
  store(
    { id: "a", from: NEWS, inbox: "read", day: "2030-01-01" },
    { id: "b", from: NEWS, inbox: "read", day: "2030-01-02", mailbox: SECOND },
    { id: "c", from: NEWS, inbox: "read", day: "2030-01-03" }
  )
  expect(ids(NEWS)).toEqual(["c", "a"])
  // Sorted, so the gate's order does not matter: SHA-256 of ["a","c"].
  expect(archiveIdsHash(archiveBatch(db, NEWS))).toBe(
    "87494a1b580146b76dc4a0a3dba956cf3dc59c5a1d1e55bc177a29f47beb0c81"
  )
  expect(archiveBatch(db, NEWS).left).toBe(1)
})
