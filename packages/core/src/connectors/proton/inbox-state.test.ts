import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { openDataDb } from "../../ledger/db"
import { createProfileStore } from "../../profile/store"
import type { ProfileStore } from "../../profile/store"
import { resolveConfig } from "./config"
import { readProtonInboxState } from "./inbox-state"
import { MemorySource, plainMessage, raw } from "./memory-source.test-support"
import { syncProton } from "./sync"

const NOW = new Date("2026-10-20T12:00:00.000Z")

let db: DatabaseSync
let source: MemorySource
let profile: ProfileStore

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  db = openDataDb(":memory:")
  source = new MemorySource()
  profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "proton",
    accountRef: "owner@example.invalid",
    entityId: entity.id,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

const config = resolveConfig({
  username: "owner@example.invalid",
  folders: ["INBOX"],
})
const sync = () => syncProton(db, source, config, profile)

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

const windows = (): string[] =>
  source.calls.filter((call) => call.startsWith("listFlags"))

test("mail read, archived or deleted in Proton changes state at the next sync", async () => {
  source.addFolder(
    "INBOX",
    "7",
    ["kept", "read", "gone"].map((id, i) => ({
      uid: i + 1,
      raw: plainMessage(id),
    }))
  )
  source.flags = [
    { messageId: "<gone@example.com>", seen: false },
    { messageId: "<read@example.com>", seen: false },
    { messageId: "<kept@example.com>", seen: false },
  ]
  await sync()
  expect(states()).toEqual({
    "<kept@example.com>": 1,
    "<read@example.com>": 1,
    "<gone@example.com>": 1,
  })
  source.flags = [
    { messageId: "<read@example.com>", seen: true },
    { messageId: "<kept@example.com>", seen: false },
  ]
  await sync()
  expect(states()).toEqual({ "<kept@example.com>": 1, "<read@example.com>": 0 })
})

test("ids are stored in the form the index gives them", async () => {
  const encoded = "=?utf-8?q?=3Codd=40example=2Ecom=3E?="
  source.addFolder("INBOX", "7", [
    {
      uid: 1,
      raw: raw([
        "From: Ada Example <ada@example.com>",
        `Message-ID: ${encoded}`,
        "",
        "encoded id",
      ]),
    },
    {
      uid: 2,
      raw: raw(["From: Ada Example <ada@example.com>", "", "no id"]),
    },
  ])
  source.flags = [
    { messageId: "proton:INBOX:7:2", seen: true },
    { messageId: encoded, seen: false },
  ]
  await sync()
  expect(states()).toEqual({ "<odd@example.com>": 1, "proton:INBOX:7:2": 0 })
})

test("a state read that fails leaves the previous state, and the sync succeeds", async () => {
  source.addFolder("INBOX", "7", [{ uid: 1, raw: plainMessage("a") }])
  source.flags = [{ messageId: "<a@example.com>", seen: false }]
  await sync()
  source.addFolder("INBOX", "7", [
    { uid: 1, raw: plainMessage("a") },
    { uid: 2, raw: plainMessage("b") },
  ])
  source.flags = []
  source.failFlags = new Error("connection lost")
  expect(await sync()).toMatchObject([{ folder: "INBOX", inserted: 1 }])
  expect(states()).toEqual({ "<a@example.com>": 1 })
})

test("a cut list is read again over fewer days, and claims only those", async () => {
  source.flagLimit = 2
  source.flags = [
    { messageId: "<a@example.com>", seen: false, received: "2026-10-19" },
    { messageId: "<b@example.com>", seen: true, received: "2026-10-14" },
    { messageId: "<c@example.com>", seen: true, received: "2026-10-08" },
  ]
  const state = await readProtonInboxState(source, NOW)
  expect(state.since).toBe("2026-10-13")
  expect([...state.unread]).toEqual([
    ["<a@example.com>", true],
    ["<b@example.com>", false],
  ])
  // Each asks for a day more than it would claim.
  expect(windows()).toEqual([
    "listFlags INBOX 2026-09-18",
    "listFlags INBOX 2026-10-05",
    "listFlags INBOX 2026-10-12",
  ])
})

test("a list cut even for one day is not a state", async () => {
  source.flagLimit = 0
  source.flags = [{ messageId: "<a@example.com>", seen: false }]
  await expect(readProtonInboxState(source, NOW)).rejects.toThrow(
    "the inbox list is cut even for one day"
  )
  expect(windows()).toHaveLength(5)
})

test("two copies of one message are unread when either is", async () => {
  source.flags = [
    { messageId: "<a@example.com>", seen: false },
    { messageId: "<a@example.com>", seen: true },
  ]
  const state = await readProtonInboxState(source, NOW)
  expect([...state.unread]).toEqual([["<a@example.com>", true]])
})
