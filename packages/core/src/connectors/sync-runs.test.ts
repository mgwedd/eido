import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { ProtonDriveClient, ThingsClient } from "@eido/gate"
import type { GateConnectorHealth, MessagesMessage } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import { addDocs, ledgerFixture, testDoc } from "../ledger/ledger.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import {
  createAppleCalendarSyncRuntime,
  createDriveSyncRuntime,
  createThingsSyncRuntime,
} from "../main"
import type { ConnectorHealthReader } from "./health-aware-sync"
import { createDriveClient } from "./drive/client"
import { fakeDrive } from "./drive/fake-drive.test-support"
import { createScheduledFiles, FILES_SYNC_EVERY_MS } from "./files/scheduled"
import { createGmailClient } from "./gmail/client"
import { resolveGmailConfig } from "./gmail/config"
import { createFakeGmail, seedInbox } from "./gmail/fake-gmail.test-support"
import { syncGmailWithHealth } from "./gmail/sync"
import { MIRA_CHAT, text } from "./messages/messages.test-support"
import { createMessagesSyncRuntime } from "./messages"
import { createProtonDriveSync } from "./proton-drive/sync"
import { resolveConfig } from "./proton/config"
import { BusyError } from "./proton/errors"
import { MemorySource, plainMessage } from "./proton/memory-source.test-support"
import { syncProtonWithHealth } from "./proton/sync"
import { assignSimpleFinAccount } from "./simplefin/accounts"
import type { SimpleFinClient } from "./simplefin/client"
import { createSimpleFinRuntime } from "./simplefin/runtime"
import {
  syncBegan,
  syncBehind,
  syncEnded,
  syncOff,
  syncRuns,
} from "./sync-runs"

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const quiet = (): void => undefined
const known = new Set([
  "gmail",
  "proton-mail",
  "messages",
  "things",
  "simplefin",
  "drive",
  "apple-eventkit",
])

let db: DatabaseSync
let profile: LedgerFixture["profile"]
let entityId: string
/** The connectors the gate has. */
let pinned: Set<string>
let gate: ConnectorHealthReader

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
  entityId = fixture.property.id
  await profile.setDefaultEntityId(entityId)
  pinned = new Set(known)
  gate = {
    getConnectorHealth: () =>
      Promise.resolve(
        [...pinned].map((name): GateConnectorHealth["connectors"][number] => ({
          name,
          health: "healthy",
          consecutiveFailures: 0,
        }))
      ),
  }
})

const run = (connector: string) =>
  syncRuns(db).find((one) => one.connector === connector)

/** What a source looks like that was read to the end, some moments ago at most. */
const whole = {
  caughtUp: true,
  syncedAt: expect.any(String) as string,
  firstSeq: expect.any(Number) as number,
}

describe("how far a source was read", () => {
  it("is known from its first read, and keeps what an earlier read reached when one fails", async () => {
    await syncBegan(db, "gmail")
    expect(run("gmail")).toEqual({ connector: "gmail", caughtUp: false })
    addDocs(db, [{ ...testDoc("a"), entityId }])
    await syncEnded(db, "gmail", { syncedAt: "2030-01-01T00:00:00.000Z" })
    const read = {
      connector: "gmail",
      caughtUp: true,
      syncedAt: "2030-01-01T00:00:00.000Z",
      firstSeq: 1,
    }
    expect(run("gmail")).toEqual(read)
    await syncBegan(db, "gmail")
    expect(run("gmail")).toEqual(read)
    // Later reads do not move where the first one ended.
    addDocs(db, [{ ...testDoc("b"), entityId }])
    await syncBehind(db, "gmail")
    expect(run("gmail")).toEqual({ ...read, caughtUp: false })
    await syncEnded(db, "gmail", { syncedAt: "2030-01-02T00:00:00.000Z" })
    expect(run("gmail")).toEqual({
      ...read,
      syncedAt: "2030-01-02T00:00:00.000Z",
    })
  })

  it("is not told of a source that is off until it is read again", async () => {
    await syncOff(db, "gmail")
    expect(syncRuns(db)).toEqual([])
    await syncEnded(db, "gmail")
    await syncOff(db, "gmail")
    expect(syncRuns(db)).toEqual([])
    await syncBegan(db, "gmail")
    expect(run("gmail")).toMatchObject(whole)
  })
})

describe("each source", () => {
  it("Gmail is catching up while a full read has pages left, first or again", async () => {
    const gmail = createFakeGmail()
    seedInbox(gmail, 3)
    const sync = () =>
      syncGmailWithHealth(
        gate,
        db,
        createGmailClient(gmail.transport),
        resolveGmailConfig({ batchSize: 1, fullSyncLimit: 10 }),
        { accountRef: "owner@example.com", entities: profile }
      )
    const failAt = (path: string, page: string) =>
      gmail.failOnce(
        (url) =>
          url.pathname.endsWith(path) &&
          url.searchParams.get("pageToken") === page,
        () => new Response("{}", { status: 500 })
      )
    failAt("/messages", "1")
    await expect(sync()).rejects.toThrow()
    expect(run("gmail")).toEqual({ connector: "gmail", caughtUp: false })
    await sync()
    const read = run("gmail")
    expect(read).toMatchObject(whole)

    // An ordinary run that fails leaves the last whole one standing.
    gmail.failOnce(
      (url) => url.pathname.endsWith("/history"),
      () => new Response("{}", { status: 500 })
    )
    await expect(sync()).rejects.toThrow()
    expect(run("gmail")).toEqual(read)

    // The history is gone, so the mailbox is read again from the start.
    gmail.expireHistory()
    failAt("/messages", "2")
    await expect(sync()).rejects.toThrow()
    expect(run("gmail")).toEqual({ ...read, caughtUp: false })
    await sync()
    expect(run("gmail")).toMatchObject(whole)

    pinned.delete("gmail")
    await sync()
    expect(run("gmail")).toBeUndefined()
  })

  it("Proton Mail is catching up while a folder is read from the start", async () => {
    const source = new MemorySource()
    const inbox = [1, 2, 3].map((uid) => ({
      uid,
      raw: plainMessage(`proton-${String(uid)}`),
    }))
    source.addFolder("Sent", "7", [])
    source.addFolder("INBOX", "7", inbox)
    const config = {
      ...resolveConfig({ username: "assistant@example.com" }),
      batchSize: 1,
    }
    const sync = () => syncProtonWithHealth(gate, db, source, config, profile)
    source.failFetchOn = { call: 2, error: new BusyError("synthetic") }
    await expect(sync()).rejects.toThrow()
    expect(run("proton-mail")).toEqual({
      connector: "proton-mail",
      caughtUp: false,
    })
    await sync()
    const read = run("proton-mail")
    expect(read).toMatchObject(whole)

    source.renumber("INBOX", "8", 11)
    source.failFetchOn = { call: 5, error: new BusyError("synthetic") }
    const failed = await sync().catch(() => "failed")
    expect(failed).toBe("failed")
    expect(run("proton-mail")).toEqual({ ...read, caughtUp: false })
    source.failFetchOn = undefined
    await sync()
    expect(run("proton-mail")).toMatchObject(whole)
    pinned.delete("proton-mail")
    await sync()
    expect(run("proton-mail")).toBeUndefined()
  })

  it("Messages is catching up until its last page is in", async () => {
    const pages: MessagesMessage[][] = [
      [text("g1", "2030-01-09T09:00:00Z", "One")],
      [text("g2", "2030-01-09T10:00:00Z", "Two")],
    ]
    let away = true
    let asked = 0
    const sync = createMessagesSyncRuntime({
      db,
      gate,
      entities: profile,
      log: quiet,
      client: {
        sync: () => {
          const page = asked++
          if (page === 1 && away) return Promise.reject(new Error("away"))
          return Promise.resolve({
            conversations: [MIRA_CHAT],
            choice: "a".repeat(64),
            messages: pages[page] ?? [],
            nextCursor: { rowid: page + 1, changedAt: "0" },
            more: page === 0,
          })
        },
        people: () => Promise.resolve({ names: "known", people: [] }),
        present: ({ guids }) => Promise.resolve({ present: guids }),
      },
    })
    await sync()
    expect(run("messages")).toEqual({ connector: "messages", caughtUp: false })
    away = false
    await sync()
    expect(run("messages")).toMatchObject(whole)
    pinned.delete("messages")
    await sync()
    expect(run("messages")).toBeUndefined()
  })

  it("Things is read whole in one run, or not at all", async () => {
    let away = true
    const client: ThingsClient = {
      listTodos: () =>
        away ? Promise.reject(new Error("away")) : Promise.resolve([]),
      getItem: () => Promise.reject(new Error("not asked")),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    let now = NOW
    const { tick } = createThingsSyncRuntime({
      db,
      gate,
      client,
      entities: profile,
      readEveryMs: 1,
      log: quiet,
      now: () => (now += 60_000),
    })
    await tick()
    expect(run("things")).toEqual({ connector: "things", caughtUp: false })
    away = false
    await tick()
    expect(run("things")).toMatchObject(whole)
    pinned.delete("things")
    await tick()
    expect(run("things")).toBeUndefined()
  })

  it("the calendars are read whole only when none of them failed", async () => {
    let away = true
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate,
      entities: profile,
      selection: { kind: "all" },
      log: quiet,
      client: {
        listCalendars: () =>
          Promise.resolve({
            calendars: ["cal-a", "cal-b"].map((id) => ({
              id,
              title: id,
              writable: true,
            })),
          }),
        listEvents: ({ calendarId }) =>
          away && calendarId === "cal-b"
            ? Promise.reject(new Error("away"))
            : Promise.resolve({ events: [] }),
      },
    })
    await sync()
    expect(run("apple-eventkit")).toEqual({
      connector: "apple-eventkit",
      caughtUp: false,
    })
    away = false
    await sync()
    expect(run("apple-eventkit")).toMatchObject(whole)
    pinned.delete("apple-eventkit")
    await sync()
    expect(run("apple-eventkit")).toBeUndefined()
  })

  it("SimpleFIN is catching up while an account waits for its older transactions", async () => {
    db.prepare(
      "INSERT INTO accounts (id, connector, name, currency) VALUES ('acc', 'simplefin', 'Everyday', 'USD')"
    ).run()
    let away = true
    const client: SimpleFinClient = {
      getAccounts: () =>
        away
          ? Promise.reject(new Error("away"))
          : Promise.resolve({ accounts: [], errors: [], incomplete: false }),
    }
    let now = NOW
    const runtime = createSimpleFinRuntime({
      db,
      gate,
      client,
      log: quiet,
      now: () => now,
    })
    await runtime.sync()
    expect(run("simplefin")).toEqual({
      connector: "simplefin",
      caughtUp: false,
    })
    away = false
    await runtime.sync()
    expect(run("simplefin")).toEqual({
      connector: "simplefin",
      ...whole,
      syncedAt: new Date(NOW).toISOString(),
    })

    await assignSimpleFinAccount(db, "acc", entityId)
    away = true
    now += 60_000
    await runtime.backfill()
    expect(run("simplefin")?.caughtUp).toBe(false)
    away = false
    await runtime.backfill()
    // The backfill read older transactions, and not what came since the last sync.
    expect(run("simplefin")).toMatchObject({
      caughtUp: true,
      syncedAt: new Date(NOW).toISOString(),
    })
    pinned.delete("simplefin")
    await runtime.syncNow()
    expect(run("simplefin")).toBeUndefined()
  })

  it("Drive is catching up while files wait for a first try, and counts from its last check", async () => {
    const fake = await fakeDrive()
    try {
      const put = (id: string) =>
        fake.files.set(id, {
          id,
          name: id,
          mimeType: "text/plain",
          text: `Text of ${id}`,
        })
      for (let i = 0; i < 21; i++) put(`f${String(i)}`)
      let now = NOW
      const { tick } = createDriveSyncRuntime({
        db,
        gate,
        client: createDriveClient(fake.transport),
        entities: profile,
        checkEveryMs: 60 * 60_000,
        log: quiet,
        now: () => now,
      })
      const checkedAt = new Date(NOW).toISOString()
      // One tick reads twenty files.
      await tick()
      expect(run("drive")).toEqual({
        connector: "drive",
        caughtUp: false,
        syncedAt: checkedAt,
      })
      now += 60_000
      await tick()
      expect(run("drive")).toEqual({
        connector: "drive",
        ...whole,
        syncedAt: checkedAt,
      })
      pinned.delete("drive")
      await tick()
      expect(run("drive")).toBeUndefined()
    } finally {
      await fake.close()
    }
  }, 20_000)

  it("Proton Drive is as far as the folder listed longest ago, and off with none signed", async () => {
    let signed = [
      { id: "trips", name: "Trips" },
      { id: "house", name: "House" },
    ]
    const away = new Set(["house"])
    const drive: ProtonDriveClient = {
      folders: () => Promise.resolve({ folders: signed }),
      list: (folder) =>
        away.has(folder)
          ? Promise.reject(new GateRequestError(503, "unavailable", "down"))
          : Promise.resolve({ files: [], unreadable: 0, truncated: false }),
      read: () => Promise.reject(new Error("not asked")),
    }
    let now = NOW
    const { tick } = createProtonDriveSync({
      db,
      drive,
      parser: undefined,
      entityId: () => Promise.resolve(entityId),
      onIngested: quiet,
      log: quiet,
      now: () => now,
    })
    await tick()
    expect(run("proton-drive")).toEqual({
      connector: "proton-drive",
      caughtUp: false,
    })
    away.clear()
    now += 60 * 60_000
    await tick()
    expect(run("proton-drive")).toEqual({
      connector: "proton-drive",
      ...whole,
      syncedAt: new Date(NOW).toISOString(),
    })
    signed = []
    await tick()
    expect(run("proton-drive")).toBeUndefined()
  })

  it("the files are as far as the folder read longest ago, and off with none approved", async () => {
    let roots = ["one", "two"]
    const away = new Set(["two"])
    let now = NOW
    const tick = createScheduledFiles({
      db,
      files: {
        roots: () =>
          Promise.resolve({
            roots: roots.map((id) => ({
              id,
              root: {
                path: `/synthetic/${id}`,
                dev: "1",
                ino: "1",
                trashDir: ".eido-trash",
              },
            })),
          }),
        sync: (id) =>
          away.has(id)
            ? Promise.reject(new Error("away"))
            : Promise.resolve({
                documents: [],
                coverage: "complete",
                cursor: {
                  partial: false,
                  indexedFiles: 0,
                  noteCount: 0,
                  skippedCount: 0,
                },
              }),
      },
      onIngested: quiet,
      log: quiet,
      now: () => now,
    })
    await tick()
    expect(run("files")).toEqual({ connector: "files", caughtUp: false })
    away.clear()
    now += 60_000
    await tick()
    const first = {
      connector: "files",
      ...whole,
      syncedAt: new Date(NOW).toISOString(),
    }
    expect(run("files")).toEqual(first)
    // One folder that cannot be read any more holds the time back.
    away.add("one")
    now += FILES_SYNC_EVERY_MS
    await tick()
    expect(run("files")).toMatchObject({
      syncedAt: new Date(NOW).toISOString(),
    })
    roots = []
    await tick()
    expect(run("files")).toBeUndefined()
  })
})
