import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { GateRequestError, GateUnavailableError } from "@eido/gate"
import type { ProtonDriveClient } from "@eido/gate"
import type { GateProtonDriveListing, ProtonDriveFile } from "@eido/schemas"
import { openIndex } from "../../index/index"
import { search } from "../../index/search"
import { createProtonDriveSync, driveSourceRef } from "./sync"
import type { ProtonDriveSync } from "./sync"

const HOUR = 60 * 60_000
const file = (
  id: string,
  name: string,
  change: Partial<ProtonDriveFile> = {}
): ProtonDriveFile => ({
  id,
  revision: `${id}~1`,
  name,
  path: [],
  mediaType: "text/plain",
  size: 5,
  modifiedAt: "2026-12-01T10:00:00.000Z",
  ...change,
})

let db: DatabaseSync
let now: number
let signed: { id: string; name: string }[]
let holds: Map<string, GateProtonDriveListing>
let content: Map<string, string>
let calls: string[]
let refuse: Error | undefined
let ingested: string[]
let logged: { event: string; fields: Record<string, string | number> }[]
let sync: ProtonDriveSync
let ended: string[]

const listing = (...files: ProtonDriveFile[]): GateProtonDriveListing => ({
  files,
  unreadable: 0,
  truncated: false,
})

beforeEach(() => {
  db = openIndex(":memory:")
  now = Date.parse("2026-12-22T00:00:00Z")
  signed = [{ id: "trips", name: "Trips" }]
  holds = new Map([
    [
      "trips",
      listing(
        file("f1", "plan.md", { path: ["Japan"] }),
        file("f2", "photo.jpg")
      ),
    ],
  ])
  content = new Map([["f1", "pack the blue umbrella"]])
  calls = []
  refuse = undefined
  ingested = []
  logged = []
  ended = []
  const drive: ProtonDriveClient = {
    folders: () => {
      calls.push("folders")
      return refuse === undefined
        ? Promise.resolve({ folders: signed })
        : Promise.reject(refuse)
    },
    list: (folder) => {
      calls.push(`list ${folder}`)
      const held = holds.get(folder)
      return held === undefined
        ? Promise.reject(
            new GateRequestError(503, "unavailable", "secret text")
          )
        : Promise.resolve(held)
    },
    read: (_folder, id) => {
      calls.push(`read ${id}`)
      const text = content.get(id)
      if (text === "(down)")
        return Promise.reject(new GateRequestError(503, "unavailable", "down"))
      return text === undefined
        ? Promise.reject(new GateRequestError(404, "unavailable", "gone"))
        : Promise.resolve({
            contentBase64: Buffer.from(text, "latin1").toString("base64"),
          })
    },
  }
  sync = createProtonDriveSync({
    db,
    drive,
    parser: {
      parseBytes: () => Promise.reject(new Error("no parser in this test")),
    },
    entityId: () => Promise.resolve(undefined),
    onIngested: (documents) =>
      ingested.push(...documents.map(({ title }) => title ?? "")),
    log: (event, fields) => logged.push({ event, fields }),
    syncStatus: {
      synced: (name) => ended.push(`${name} synced`),
      failed: (name) => ended.push(`${name} failed`),
      idle: (name) => ended.push(`${name} idle`),
    },
    now: () => now,
  })
})
afterEach(() => {
  db.close()
})

const found = (text: string) =>
  search(db, { text, limit: 10, fuzzy: false }).map((hit) => hit.sourceRef)

describe("a signed folder", () => {
  it("is searchable by content and by name, and other files by name alone", async () => {
    await sync.tick()
    expect(found("umbrella")).toEqual([driveSourceRef("trips", "f1")])
    expect(found("Japan")).toEqual([driveSourceRef("trips", "f1")])
    expect(found("photo")).toEqual([driveSourceRef("trips", "f2")])
    expect(calls).toEqual(["folders", "list trips", "read f1"])
    expect(ingested.sort()).toEqual(["Japan/plan.md", "photo.jpg"])
  })

  it("is listed again only after hours, and only a changed file is fetched", async () => {
    await sync.tick()
    now += HOUR
    await sync.tick()
    expect(calls.filter((call) => call !== "folders")).toHaveLength(2)
    now += 6 * HOUR
    calls = []
    await sync.tick()
    expect(calls).toEqual(["folders", "list trips"])
    now += 6 * HOUR
    calls = []
    holds.set(
      "trips",
      listing(file("f1", "plan.md", { revision: "f1~2", path: ["Japan"] }))
    )
    content.set("f1", "pack the red scarf")
    await sync.tick()
    expect(calls).toEqual(["folders", "list trips", "read f1"])
    expect(found("umbrella")).toEqual([])
    expect(found("scarf")).toEqual([driveSourceRef("trips", "f1")])
    expect(found("photo")).toEqual([])
  })

  it("leaves the index once it is not signed, without asking Proton anything", async () => {
    await sync.tick()
    signed = []
    calls = []
    await sync.tick()
    expect(found("umbrella")).toEqual([])
    expect(calls).toEqual(["folders"])
    signed = [{ id: "trips", name: "Trips" }]
    await sync.tick()
    expect(found("umbrella")).toHaveLength(1)
  })

  it("keeps what is indexed when the gate cannot say what is signed", async () => {
    await sync.tick()
    refuse = new GateUnavailableError("down")
    await sync.tick()
    expect(found("umbrella")).toHaveLength(1)
  })

  it("removes nothing on a listing that did not see everything", async () => {
    await sync.tick()
    now += 7 * HOUR
    holds.set("trips", { files: [], unreadable: 1, truncated: false })
    await sync.tick()
    expect(found("umbrella")).toHaveLength(1)
    now += 7 * HOUR
    holds.set("trips", { files: [], unreadable: 0, truncated: true })
    await sync.tick()
    expect(found("umbrella")).toHaveLength(1)
  })
})

describe("trouble", () => {
  it("with one file drops its old text and goes on with the rest", async () => {
    await sync.tick()
    now += 7 * HOUR
    holds.set(
      "trips",
      listing(
        file("f1", "plan.md", { revision: "f1~2" }),
        file("f3", "broken.txt"),
        file("f4", "scan.pdf"),
        file("f5", "ok.txt")
      )
    )
    content = new Map([
      ["f3", "\xff\xfe"],
      ["f4", "%PDF"],
      ["f5", "a green kettle"],
    ])
    await sync.tick()
    expect(found("umbrella")).toEqual([])
    expect(found("kettle")).toHaveLength(1)
    expect(logged.at(-1)).toEqual({
      event: "proton_drive_synced",
      fields: { files: 4, skipped: 3, truncated: 0 },
    })
  })

  it("reaching Proton stops the folder, keeps what is done and waits before the next try", async () => {
    holds.set("trips", listing(file("f1", "plan.md"), file("f6", "later.txt")))
    content.set("f6", "(down)")
    await sync.tick()
    expect(found("umbrella")).toHaveLength(1)
    expect(logged).toEqual([
      { event: "proton_drive_sync_failed", fields: { reason: "gate_503" } },
    ])
    calls = []
    await sync.tick()
    expect(calls).toEqual(["folders"])
    now += HOUR
    content.set("f6", "a late train")
    await sync.tick()
    expect(calls.slice(1)).toEqual(["folders", "list trips", "read f6"])
    expect(found("train")).toHaveLength(1)
  })

  it("is told, and one folder that was read does not make up for another", async () => {
    signed = []
    await sync.tick()
    expect(ended.splice(0)).toEqual(["proton-drive idle"])
    signed = [
      { id: "gone", name: "Gone" },
      { id: "trips", name: "Trips" },
    ]
    await sync.tick()
    expect(ended.splice(0)).toEqual(["proton-drive failed"])
    signed = [{ id: "trips", name: "Trips" }]
    now += 7 * HOUR
    await sync.tick()
    expect(ended.splice(0)).toEqual(["proton-drive synced"])
    // Nothing was due, so there is nothing to tell.
    now += HOUR
    await sync.tick()
    expect(ended).toEqual([])
  })

  it("logs no text of the gate's", async () => {
    signed = [{ id: "gone", name: "Gone" }]
    await sync.tick()
    expect(JSON.stringify(logged)).toContain("gate_503")
    expect(JSON.stringify(logged)).not.toContain("secret")
  })

  it("reads a broken cursor as nothing indexed yet", async () => {
    await sync.tick()
    for (const cursor of ["{", "3", '{"files":{"f1":1}}']) {
      db.prepare("UPDATE cursors SET cursor = ?").run(cursor)
      calls = []
      await sync.tick()
      expect(calls).toContain("read f1")
    }
  })
})

it("stores nothing after it is stopped, and runs once at a time", async () => {
  const running = sync.tick()
  expect(sync.tick()).toBe(running)
  sync.stop()
  await running
  expect(found("umbrella")).toEqual([])
  expect(logged).toEqual([])
})
