import type { DatabaseSync } from "node:sqlite"
import { FEATURES, sourceOf, wordsOf } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import type { SyncRecord } from "../connectors/sync-status"
import { openIndex } from "../index/schema"
import {
  createCoreHealth,
  FAILED_RUNS,
  MODEL_START_MS,
  modelCode,
  syncCode,
} from "./facts"
import type { CoreHealthInput } from "./facts"

const HOUR = 60 * 60_000
const record = (change: Partial<SyncRecord> = {}): SyncRecord => ({
  name: "gmail",
  failures: 0,
  synced: false,
  idle: false,
  since: 0,
  everyMs: 15 * 60_000,
  ...change,
})

describe("syncCode", () => {
  test("one or two failed runs are a bad moment, three are a problem", () => {
    const failed = (failures: number) =>
      syncCode(
        record({ failures, reason: "run_failed", synced: true }),
        0,
        true
      )
    expect(failed(FAILED_RUNS - 1)).toBe("synced")
    expect(failed(FAILED_RUNS)).toBe("failing")
  })

  test("a sync that hangs reports no failure, so silence far beyond its pace is one", () => {
    const sync = record({ synced: true })
    const longest = 2 * sync.everyMs + HOUR
    expect(syncCode(sync, longest, true)).toBe("synced")
    expect(syncCode(sync, longest + 1, true)).toBe("failing")
  })

  test("asks whose mail it is rather than calling it a failure", () => {
    expect(
      syncCode(record({ failures: 9, reason: "entity_required" }), 0, false)
    ).toBe("no-owner")
  })

  test("says nothing of a sync with nothing to read, and tells new from read before", () => {
    expect(syncCode(record({ failures: 9, idle: true }), 0, true)).toBe(
      undefined
    )
    expect(syncCode(record(), 0, false)).toBe("not-yet")
    expect(syncCode(record(), 0, true)).toBe("synced")
  })
})

describe("modelCode", () => {
  const model = { configured: true, connected: false, failingForMs: undefined }
  test.each([
    [{ ...model, configured: false }, "not-set"],
    [{ ...model, connected: true }, "ok"],
    [model, undefined],
    [{ ...model, failingForMs: MODEL_START_MS }, undefined],
    [{ ...model, failingForMs: MODEL_START_MS + 1 }, "failing"],
  ])("%o is %s", (input, code) => {
    expect(modelCode(input)).toBe(code)
  })
})

describe("createCoreHealth", () => {
  let db: DatabaseSync
  let at: number
  let syncs: SyncRecord[]
  beforeEach(() => {
    db = openIndex(":memory:")
    at = 0
    syncs = []
  })
  afterEach(() => {
    db.close()
  })

  const health = (change: Partial<CoreHealthInput> = {}) => {
    const collect = createCoreHealth({
      db,
      syncs: () => syncs,
      indexFailing: () => false,
      waitingFiles: () => 0,
      model: () => undefined,
      defaultEntity: () => Promise.resolve("entity-1"),
      ownerName: () => Promise.resolve("Sam Example"),
      reads: { calendars: false, folders: false },
      pickedFolders: () => Promise.resolve(0),
      connections: () => Promise.resolve([]),
      now: () => at,
      ...change,
    })
    return async () => {
      const facts: Fact[] = await collect()
      for (const fact of facts) {
        // Anything else the gate would refuse, and with it the whole report.
        expect([fact.check, sourceOf(fact.check)]).toEqual([fact.check, "core"])
        expect(wordsOf(FEATURES, fact)).toBeDefined()
      }
      return Object.fromEntries(
        facts.map(({ check, code, detail }) => [
          check,
          detail === undefined ? code : `${code} (${detail})`,
        ])
      )
    }
  }

  test("answers for a core with nothing turned on", async () => {
    expect(await health()()).toEqual({
      "apple.calendars": "off",
      "files.reading": "off",
      "profile.person": "set",
      "search.index": "ok",
    })
  })

  test("says how the last read of the inbox went, when there is a mailbox", async () => {
    expect(await health({ inbox: () => undefined })()).not.toHaveProperty(
      "inbox.read"
    )
    expect(await health({ inbox: () => "failing" })()).toMatchObject({
      "inbox.read": "failing",
    })
  })

  test("names every sync by its own check", async () => {
    syncs = [
      "gmail",
      "drive",
      "proton-mail",
      "proton-drive",
      "apple-eventkit",
      "things",
      "messages",
      "files",
      "simplefin",
      "a-sync-nobody-declared",
    ].map((name) => record({ name, synced: true }))
    const facts = await health()()
    expect(
      Object.keys(facts).filter((check) => check.endsWith(".sync"))
    ).toEqual([
      "gmail.sync",
      "google-drive.sync",
      "proton-mail.sync",
      "proton-drive.sync",
      "apple.sync",
      "things.sync",
      "messages.sync",
      "files.sync",
      "simplefin.sync",
    ])
  })

  test("knows from the index what was read before this start", async () => {
    syncs = [record(), record({ name: "proton-mail" })]
    const read = health()
    expect(await read()).toMatchObject({
      "gmail.sync": "not-yet",
      "proton-mail.sync": "not-yet",
    })
    const insert = db.prepare(
      "INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES (?, 'a', '1', '2027-01-01T00:00:00Z')"
    )
    insert.run("gmail")
    insert.run("proton")
    expect(await read()).toMatchObject({
      "gmail.sync": "synced",
      "proton-mail.sync": "synced",
    })
  })

  test("a night asleep is not a sync that hangs; as long awake is", async () => {
    syncs = [record({ synced: true })]
    const read = health()
    await read()
    at += 8 * HOUR
    expect((await read())["gmail.sync"]).toBe("synced")
    for (let minute = 0; minute < 3 * 60; minute++) {
      at += 60_000
      await read()
    }
    expect((await read())["gmail.sync"]).toBe("failing")
    // A good run starts the count again.
    syncs = [record({ synced: true, since: at })]
    expect((await read())["gmail.sync"]).toBe("synced")
  })

  test("says that a connected calendar and a picked folder are not read", async () => {
    const connections = (healthy: boolean) => () =>
      Promise.resolve([
        {
          name: "apple-eventkit",
          health: healthy ? ("healthy" as const) : ("open" as const),
          consecutiveFailures: 0,
        },
      ])
    const pickedFolders = () => Promise.resolve(2)
    expect(
      await health({ connections: connections(true), pickedFolders })()
    ).toMatchObject({
      "apple.calendars": "none-chosen",
      "files.reading": "not-read",
    })
    expect(await health({ connections: connections(false) })()).toMatchObject({
      "apple.calendars": "off",
    })
    expect(
      await health({
        connections: connections(true),
        pickedFolders,
        reads: { calendars: true, folders: true },
      })()
    ).toMatchObject({ "apple.calendars": "chosen", "files.reading": "on" })
  })

  test("does not blame a setting while the gate is away", async () => {
    const away = () => Promise.reject(new Error("the gate is away"))
    expect(
      await health({ connections: away, pickedFolders: away })()
    ).toMatchObject({ "apple.calendars": "off", "files.reading": "off" })
  })

  test("says what waits: the person, files, the index and the model", async () => {
    expect(
      await health({
        defaultEntity: () => Promise.resolve(null),
        waitingFiles: () => 12,
        model: () => "failing",
      })()
    ).toMatchObject({
      "profile.person": "missing",
      "search.index": "behind (12)",
      "model.use": "failing",
    })
    expect(
      await health({ ownerName: () => Promise.resolve("") })()
    ).toMatchObject({ "profile.person": "unnamed" })
    expect(
      await health({ waitingFiles: () => 12, indexFailing: () => true })()
    ).toMatchObject({ "search.index": "failing" })
  })

  test.each([
    [{ stored: 0, waiting: 0, bankProblem: true }, undefined],
    [{ stored: 3, waiting: 2, bankProblem: true }, "waiting (2)"],
    [{ stored: 3, waiting: 0, bankProblem: true }, "bank-problem"],
    [{ stored: 3, waiting: 0, bankProblem: false }, "assigned"],
  ])("bank accounts %o are %s", async (accounts, code) => {
    const facts = await health({ accounts: () => accounts })()
    expect(facts["simplefin.accounts"]).toBe(code)
  })
})
