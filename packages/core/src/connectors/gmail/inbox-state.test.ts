import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { openDataDb } from "../../ledger/db"
import { createProfileStore } from "../../profile/store"
import type { IngestAccount } from "../ingest-entity"
import { createGmailClient } from "./client"
import { resolveGmailConfig } from "./config"
import { createFakeGmail, rfc822 } from "./fake-gmail.test-support"
import type { FakeGmail } from "./fake-gmail.test-support"
import { readGmailInboxState } from "./inbox-state"
import { syncGmail } from "./sync"

const NOW = new Date("2026-10-20T12:00:00.000Z")
const MINUTE = 60_000
const DAY = 86_400_000

let db: DatabaseSync
let gmail: FakeGmail
let account: IngestAccount

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  db = openDataDb(":memory:")
  gmail = createFakeGmail()
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "gmail",
    accountRef: "owner@example.invalid",
    entityId: entity.id,
  })
  account = { accountRef: "owner@example.invalid", entities: profile }
})

afterEach(() => {
  vi.useRealTimers()
})

const add = (id: string, receivedAt: number, labelIds: string[]): void => {
  gmail.add({
    id,
    threadId: `th-${id}`,
    labelIds,
    internalDate: String(receivedAt),
    raw: rfc822({
      messageId: `${id}@mail.example.invalid`,
      subject: "Lorem",
      body: `Ipsum ${id}`,
    }),
  })
}

const sync = () =>
  syncGmail(
    db,
    createGmailClient(gmail.transport),
    resolveGmailConfig({ batchSize: 10 }),
    account
  )

/** The stored state, by the id of the indexed document it joins. */
const states = (): unknown =>
  Object.fromEntries(
    db
      .prepare(
        `SELECT d.source_ref, s.unread FROM mail_inbox_state s
         JOIN documents d ON d.source = s.source AND d.source_ref = s.source_ref`
      )
      .all()
      .map((row) => [row["source_ref"], row["unread"]])
  )
const since = (): unknown =>
  db.prepare("SELECT since FROM mail_inbox_reads").get()?.["since"]

const stateListings = () =>
  gmail.requests
    .map((request) => new URL(request.url))
    .filter((url) => url.searchParams.get("q")?.startsWith("after:") === true)

test("mail read, archived or deleted in Gmail changes state at the next sync", async () => {
  for (const id of ["kept", "read", "archived", "deleted"])
    add(id, NOW.getTime() - DAY, ["INBOX", "UNREAD"])
  await sync()
  expect(states()).toEqual({ kept: 1, read: 1, archived: 1, deleted: 1 })
  expect(since()).toBe("2026-09-19")

  gmail.removeLabel("read", "UNREAD")
  gmail.removeLabel("archived", "INBOX")
  gmail.remove("deleted")
  await sync()
  expect(states()).toEqual({ kept: 1, read: 0 })
})

test("a state read that fails leaves the previous state, and the sync succeeds", async () => {
  add("old", NOW.getTime() - DAY, ["INBOX", "UNREAD"])
  await sync()
  gmail.removeLabel("old", "UNREAD")
  add("new", NOW.getTime() - MINUTE, ["INBOX", "UNREAD"])
  // The inbox listing works and the unread one does not: half an answer.
  gmail.failOnce(
    (url) => url.searchParams.getAll("labelIds").includes("UNREAD"),
    () => new Response("{}", { status: 503 })
  )
  expect((await sync())[0]).toMatchObject({ label: "INBOX", inserted: 1 })
  expect(states()).toEqual({ old: 1 })
})

test("an inbox longer than the bound is covered from the day after its oldest listed message", async () => {
  // One every 20 minutes, oldest first: the newest 1000 reach back 13 days and 21 hours.
  for (let n = 1199; n >= 0; n--)
    add(`m${n}`, NOW.getTime() - n * 20 * MINUTE, ["INBOX", "UNREAD"])
  const state = await readGmailInboxState(
    createGmailClient(gmail.transport),
    NOW
  )
  // m999 was received 2026-10-06T15:00Z.
  expect(state.since).toBe("2026-10-07")
  expect(state.unread.get("m999")).toBe(true)
  expect(state.unread.has("m1001")).toBe(false)
  expect(stateListings().length).toBeLessThanOrEqual(5)
  // Only the date of the oldest message is read, never its content.
  expect(
    gmail.requests
      .map((request) => new URL(request.url))
      .filter((url) => /\/messages\/./.test(url.pathname))
      .map((url) => url.searchParams.get("format"))
  ).toEqual(["minimal"])
})

test("an inbox whose bound does not reach past today is not a state", async () => {
  for (let n = 1100; n >= 0; n--)
    add(`m${n}`, NOW.getTime() - n * 1000, ["INBOX"])
  await expect(
    readGmailInboxState(createGmailClient(gmail.transport), NOW)
  ).rejects.toThrow("the inbox listing covers no full day")
})

test("mail outside the window is not listed", async () => {
  add("old", NOW.getTime() - 40 * DAY, ["INBOX", "UNREAD"])
  add("new", NOW.getTime() - DAY, ["INBOX"])
  const state = await readGmailInboxState(
    createGmailClient(gmail.transport),
    NOW
  )
  expect([...state.unread]).toEqual([["new", false]])
  expect(stateListings()).toHaveLength(2)
})
