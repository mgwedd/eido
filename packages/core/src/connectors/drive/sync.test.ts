import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { countMatches, getCursor, ingestBatch, search } from "../../index/index"
import { MIGRATIONS } from "../../index/schema"
import { countSearched } from "../../ask/ask"
import { packEntry } from "../../context/assemble"
import { openDataDb } from "../../ledger/db"
import { createProfileStore } from "../../profile/store"
import { EntityRequiredError } from "../ingest-entity"
import { createDriveClient } from "./client"
import type { DriveTransport } from "./client"
import { fakeDrive } from "./fake-drive.test-support"
import { driveCheckDue, syncDrive } from "./sync"

const NOW = "2026-12-01T08:00:00.000Z"
const HOUR = 60 * 60_000

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn()
})
async function fixture() {
  const fake = await fakeDrive()
  cleanup.push(fake.close)
  const db = openDataDb(":memory:")
  cleanup.push(() => db.close())
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Synthetic personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "drive",
    accountRef: "owner@example.invalid",
    entityId: entity.id,
  })
  return {
    fake,
    db,
    entity,
    profile,
    client: createDriveClient(fake.transport),
    account: { accountRef: "owner@example.invalid", entities: profile },
    now: () => Date.parse(NOW),
  }
}
function documents(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT source_ref, entity_id FROM documents WHERE source = 'drive' ORDER BY source_ref"
    )
    .all()
}
const refs = (db: DatabaseSync) => documents(db).map((row) => row["source_ref"])
const saved = (db: DatabaseSync): unknown =>
  JSON.parse(getCursor(db, "drive", "files")?.cursor ?? "null")
function setCursor(db: DatabaseSync, value: string) {
  db.prepare(
    "INSERT INTO cursors(connector,stream,cursor,updated_at) VALUES ('drive','files',?,?)"
  ).run(value, NOW)
}
const one = {
  id: "one",
  name: "First",
  mimeType: "text/plain",
  text: "First body",
}
const two = {
  id: "two",
  name: "Second",
  mimeType: "application/vnd.google-apps.document",
  text: "Second body",
}
const three = {
  id: "three",
  name: "Third",
  mimeType: "text/plain",
  text: "Third body",
}

describe("Drive check", () => {
  it("shows only the current version across edit, removal, and restore", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, { ...one, text: "oldmarker" })
    await syncDrive(f)
    const oldSha = String(
      f.db
        .prepare("SELECT sha256 FROM documents WHERE source_ref = 'one'")
        .get()?.["sha256"]
    )
    expect(
      search(f.db, { text: "oldmarker" }).map((hit) => hit.sha256)
    ).toEqual([oldSha])

    f.fake.files.set(one.id, { ...one, text: "newmarker" })
    f.fake.changes.set("end", {
      files: [one],
      newStartPageToken: "after-edit",
    })
    await syncDrive(f)
    expect(search(f.db, { text: "oldmarker" })).toEqual([])
    expect(countMatches(f.db, { text: "oldmarker" })).toBe(0)
    expect(countMatches(f.db, { text: "newmarker" })).toBe(1)
    expect(countSearched(f.db, { terms: [], wants: "find" })).toBe(1)
    expect(() => packEntry(f.db, oldSha, "[M1]", 3)).toThrow(
      "a pack entry is not in the index"
    )
    expect(refs(f.db)).toEqual(["one", "one"])

    f.fake.files.delete(one.id)
    f.fake.changes.set("after-edit", {
      removed: [one.id],
      newStartPageToken: "after-remove",
    })
    await syncDrive(f)
    expect(search(f.db, { text: "newmarker" })).toEqual([])
    expect(countSearched(f.db, { terms: [], wants: "find" })).toBe(0)

    f.fake.files.set(one.id, { ...one, text: "restoredmarker" })
    f.fake.changes.set("after-remove", {
      files: [one],
      newStartPageToken: "after-restore",
    })
    await syncDrive(f)
    expect(countMatches(f.db, { text: "restoredmarker" })).toBe(1)
    expect(countMatches(f.db, { text: "oldmarker" })).toBe(0)
  })

  it("applies the last change for a file without downloading a removed file", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, { ...one, text: "beforemarker" })
    await syncDrive(f)
    f.fake.files.delete(one.id)
    f.fake.changes.set("end", {
      files: [one],
      removed: [one.id],
      newStartPageToken: "after-remove",
    })
    await syncDrive(f)
    expect(countMatches(f.db, { text: "beforemarker" })).toBe(0)
    expect(saved(f.db)).toEqual({
      phase: "changes",
      token: "after-remove",
      checkedAt: NOW,
    })
    expect(f.fake.downloads(one.id)).toBe(1)
  })

  it("resumes a listing after a failed page, then downloads each file once", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    f.fake.failures.add("/drive/v3/files?1")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    expect(saved(f.db)).toEqual({ phase: "list", token: "start", page: "1" })
    f.fake.changes.set("start", {
      files: [one, two],
      removed: ["removed"],
      newStartPageToken: "end",
    })
    expect(await syncDrive(f)).toEqual({
      checked: true,
      read: 2,
      inserted: 2,
      failed: 0,
      waiting: 0,
    })
    expect(documents(f.db)).toEqual([
      { source_ref: "one", entity_id: f.entity.id },
      { source_ref: "two", entity_id: f.entity.id },
    ])
    const listed = f.fake.requests.filter(
      ({ path }) => path === "/drive/v3/files"
    )
    expect(listed.map(({ query }) => query.get("pageToken"))).toEqual([
      null,
      "1",
      "1",
    ])
    f.fake.changes.set("end", { files: [one, two], newStartPageToken: "later" })
    expect(await syncDrive(f)).toMatchObject({ read: 0, inserted: 0 })
    expect(refs(f.db)).toEqual(["one", "two"])
  })

  it("commits each changes page and resumes the next page after failure", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    setCursor(f.db, '{"phase":"changes","token":"start"}')
    f.fake.changes.set("start", { files: [one], nextPageToken: "page2" })
    f.fake.changes.set("page2", { files: [two], newStartPageToken: "end" })
    f.fake.failures.add("/drive/v3/changes?page2")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    expect(saved(f.db)).toEqual({ phase: "changes", token: "page2" })
    expect(await syncDrive(f)).toMatchObject({ inserted: 2, waiting: 0 })
    expect(
      f.fake.requests.filter(
        (request) =>
          request.path === "/drive/v3/changes" &&
          request.query.get("pageToken") === "start"
      )
    ).toHaveLength(1)
  })

  it("captures a document added between the listing and the changes feed", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.changes.set("start", { files: [two], newStartPageToken: "end" })
    const client = createDriveClient((request) => {
      if (new URL(request.url).pathname === "/drive/v3/changes")
        f.fake.files.set(two.id, two)
      return f.fake.transport(request)
    })
    expect(await syncDrive({ ...f, client })).toMatchObject({ inserted: 2 })
    expect(f.fake.requests[0]?.path).toBe("/drive/v3/changes/startPageToken")
    expect(refs(f.db)).toEqual(["one", "two"])
  })

  it("starts the listing over when Drive refuses a page token that got too old", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    f.fake.failures.add("/drive/v3/files?1")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    f.fake.files.set(three.id, three)
    f.fake.stalePages.add("1")
    const client = createDriveClient(async (request) => {
      const response = await f.fake.transport(request)
      f.fake.stalePages.clear()
      return response
    })
    expect(await syncDrive({ ...f, client })).toMatchObject({ inserted: 3 })
    expect(saved(f.db)).toEqual({
      phase: "changes",
      token: "end",
      checkedAt: NOW,
    })
  })

  it("gives up when the page token of the new listing is refused as well", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    f.fake.stalePages.add("1")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "cursor_expired" })
    expect(
      f.fake.requests.filter(({ path }) => path === "/drive/v3/files")
    ).toHaveLength(4)
  })

  it("never lists formats without text, and drops a file that became one", async () => {
    const f = await fixture()
    const image = { id: "image", name: "Picture", mimeType: "image/png" }
    f.fake.files.set(image.id, image)
    f.fake.files.set(one.id, one)
    expect(await syncDrive(f)).toMatchObject({ read: 1, inserted: 1 })
    expect(refs(f.db)).toEqual(["one"])
    f.fake.changes.set("end", {
      files: [image, { ...one, mimeType: "image/png" }],
      newStartPageToken: "later",
    })
    expect(await syncDrive(f)).toMatchObject({ read: 0, waiting: 0 })
    expect(countMatches(f.db, { text: "First" })).toBe(0)
    expect(f.fake.downloads(image.id)).toBe(0)
  })

  it("inherits the default entity and refuses a missing one", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    await f.profile.unassignAccount("drive", "owner@example.invalid")
    await f.profile.setDefaultEntityId(f.entity.id)
    await syncDrive(f)
    expect(documents(f.db)).toEqual([
      { source_ref: "one", entity_id: f.entity.id },
    ])
    const missing = {
      ...f,
      account: {
        accountRef: "missing@example.invalid",
        entities: {
          entityForAccount: () => Promise.resolve(null),
          getDefaultEntityId: () => Promise.resolve(null),
        },
      },
    }
    await expect(syncDrive(missing)).rejects.toBeInstanceOf(EntityRequiredError)
  })

  it("lists again when the changes token expired, downloading only what is new", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    await syncDrive(f)
    f.fake.files.set(three.id, three)
    f.fake.expired.add("end")
    f.fake.changes.set("start", { newStartPageToken: "fresh" })
    expect(await syncDrive(f)).toMatchObject({ read: 1, inserted: 1 })
    expect(refs(f.db)).toEqual(["one", "three", "two"])
    expect(f.fake.downloads(one.id)).toBe(1)
    expect(f.fake.downloads(two.id)).toBe(1)
    expect(saved(f.db)).toEqual({
      phase: "changes",
      token: "fresh",
      checkedAt: NOW,
    })
  })

  it("gives up when the fresh changes token also expires in the same run", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    await syncDrive(f)
    f.fake.expired.add("end")
    f.fake.expired.add("start")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "cursor_expired" })
    expect(saved(f.db)).toEqual({ phase: "changes", token: "start" })
    expect(
      f.fake.requests.filter((request) =>
        request.path.endsWith("startPageToken")
      )
    ).toHaveLength(2)
  })

  describe("a file removed while the changes token was expired", () => {
    async function threeIndexed() {
      const f = await fixture()
      f.fake.files.set(one.id, { ...one, text: "onemarker" })
      f.fake.files.set(two.id, { ...two, text: "twomarker" })
      f.fake.files.set(three.id, { ...three, text: "threemarker" })
      await syncDrive(f)
      f.fake.expired.add("end")
      f.fake.changes.set("start", { newStartPageToken: "fresh" })
      return f
    }
    const found = (db: DatabaseSync) =>
      ["onemarker", "twomarker", "threemarker"].filter(
        (text) => countMatches(db, { text }) === 1
      )
    it("leaves the index, and the others stay", async () => {
      const f = await threeIndexed()
      f.fake.files.delete(two.id)
      expect(await syncDrive(f)).toMatchObject({ read: 0, inserted: 0 })
      expect(found(f.db)).toEqual(["onemarker", "threemarker"])
    })
    it("leaves it when the listing was interrupted and resumed in a later run", async () => {
      const f = await threeIndexed()
      f.fake.files.delete(one.id)
      f.fake.failures.add("/drive/v3/files?1")
      await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
      expect(found(f.db)).toHaveLength(3)
      await syncDrive(f)
      expect(found(f.db)).toEqual(["twomarker", "threemarker"])
    })
    it("comes back when a later change restores it", async () => {
      const f = await threeIndexed()
      f.fake.files.delete(two.id)
      await syncDrive(f)
      f.fake.files.set(two.id, { ...two, text: "twomarker" })
      f.fake.changes.set("fresh", { files: [two], newStartPageToken: "later" })
      await syncDrive(f)
      expect(countMatches(f.db, { text: "twomarker" })).toBe(1)
    })
  })

  it.each([
    "{}",
    "not json",
    '{"phase":"changes","token":1}',
    '{"phase":"list","token":"x","page":1}',
    '{"phase":"changes","token":"x","checkedAt":1}',
  ])("refuses corrupt stored cursor %s", async (value) => {
    const f = await fixture()
    setCursor(f.db, value)
    await expect(syncDrive(f)).rejects.toMatchObject({
      code: "invalid_response",
    })
    expect(f.fake.requests).toEqual([])
  })

  it("asks Drive nothing until the last check is old enough", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    await syncDrive(f)
    f.fake.requests.length = 0
    const later = (hours: number) => ({
      ...f,
      checkEveryMs: 24 * HOUR,
      now: () => Date.parse(NOW) + hours * HOUR,
    })
    expect(await syncDrive(later(23.9))).toEqual({
      checked: false,
      read: 0,
      inserted: 0,
      failed: 0,
      waiting: 0,
    })
    expect(f.fake.requests).toEqual([])
    expect(await syncDrive(later(24))).toMatchObject({ checked: true })
    expect(f.fake.requests.map(({ path }) => path)).toEqual([
      "/drive/v3/changes",
    ])
    expect(driveCheckDue(f.db, 24 * HOUR, Date.parse(NOW) + 25 * HOUR)).toBe(
      false
    )
  })
})

describe("Drive downloads", () => {
  it("stores a renamed file under its new name without downloading it again", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    await syncDrive(f)
    const renamed = { ...one, name: "Zebra ledger" }
    f.fake.files.set(one.id, renamed)
    f.fake.changes.set("end", {
      files: [renamed],
      newStartPageToken: "later",
    })
    const stored: string[] = []
    await syncDrive({
      ...f,
      onIngested: (batch) => stored.push(...batch.map((d) => d.sourceRef)),
    })
    expect(f.fake.downloads(one.id)).toBe(1)
    expect(stored).toEqual(["one"])
    expect(search(f.db, { text: "zebra" }).map((hit) => hit.title)).toEqual([
      "Zebra ledger",
    ])
    expect(countMatches(f.db, { text: "body" })).toBe(1)
  })

  it("downloads a Google Doc again only when its modified time moved", async () => {
    const f = await fixture()
    f.fake.files.set(two.id, two)
    await syncDrive(f)
    f.fake.changes.set("end", { files: [two], newStartPageToken: "shared" })
    await syncDrive(f)
    expect(f.fake.downloads(two.id)).toBe(1)
    f.fake.files.set(two.id, {
      ...two,
      text: "editedmarker",
      modifiedTime: "2026-02-01T00:00:00.000Z",
    })
    f.fake.changes.set("shared", { files: [two], newStartPageToken: "edited" })
    await syncDrive(f)
    expect(f.fake.downloads(two.id)).toBe(2)
    expect(countMatches(f.db, { text: "editedmarker" })).toBe(1)
  })

  it("downloads the newest edits first, as many as the run allows, and goes on next run", async () => {
    const f = await fixture()
    f.fake.files.set("old", {
      ...one,
      id: "old",
      modifiedTime: "2020-01-01T00:00:00.000Z",
    })
    f.fake.files.set("new", {
      ...one,
      id: "new",
      modifiedTime: "2026-06-01T00:00:00.000Z",
    })
    f.fake.files.set("mid", {
      ...one,
      id: "mid",
      modifiedTime: "2024-01-01T00:00:00.000Z",
    })
    const run = { ...f, checkEveryMs: 24 * HOUR, maxReads: 2 }
    expect(await syncDrive(run)).toMatchObject({ read: 2, waiting: 1 })
    expect(refs(f.db)).toEqual(["mid", "new"])
    f.fake.requests.length = 0
    expect(await syncDrive(run)).toMatchObject({
      checked: false,
      read: 1,
      waiting: 0,
    })
    expect(f.fake.requests.map(({ path }) => path)).toEqual([
      "/drive/v3/files/old",
    ])
  })

  it("hands each stored document to onIngested once", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    const stored: string[] = []
    const onIngested = (docs: readonly { sourceRef: string }[]) =>
      stored.push(...docs.map((doc) => doc.sourceRef))
    await syncDrive({ ...f, onIngested })
    expect(stored.sort()).toEqual(["one", "two"])
    f.fake.changes.set("end", { files: [one], newStartPageToken: "later" })
    await syncDrive({ ...f, onIngested })
    expect(stored).toHaveLength(2)
  })

  describe("a Drive indexed before this version", () => {
    /** An index as the earlier sync left it: a document and its head, but no `drive_files` row. */
    function indexedBefore(
      f: Awaited<ReturnType<typeof fixture>>,
      text: string
    ) {
      const sha256 = "a".repeat(64)
      ingestBatch(f.db, {
        connector: "drive",
        stream: "files",
        documents: [
          {
            sha256,
            source: "drive",
            sourceRef: one.id,
            mime: one.mimeType,
            title: one.name,
            body: text,
            entityId: f.entity.id,
          },
        ],
        heads: [{ source: "drive", sourceRef: one.id, sha256 }],
        nextCursor: '{"phase":"list","token":"start"}',
      })
    }
    it("downloads nothing for a file last edited well before it was stored", async () => {
      const f = await fixture()
      f.fake.files.set(one.id, one)
      indexedBefore(f, "storedmarker")
      expect(await syncDrive(f)).toMatchObject({ read: 0, waiting: 0 })
      expect(countMatches(f.db, { text: "storedmarker" })).toBe(1)
    })
    it("downloads a file edited around the time it was stored", async () => {
      const f = await fixture()
      f.fake.files.set(one.id, {
        ...one,
        text: "editedmarker",
        modifiedTime: new Date(Date.now() - 60_000).toISOString(),
      })
      indexedBefore(f, "storedmarker")
      expect(await syncDrive(f)).toMatchObject({ read: 1, inserted: 1 })
      expect(countMatches(f.db, { text: "editedmarker" })).toBe(1)
      expect(countMatches(f.db, { text: "storedmarker" })).toBe(0)
    })
    it.each([
      [
        '{"phase":"list","token":"start","page":"7","reconcileSince":"2026-01-01T00:00:00.000Z"}',
        '{"phase":"list","token":"start"}',
      ],
      [
        '{"phase":"changes","token":"end"}',
        '{"phase":"changes","token":"end"}',
      ],
      ["not json", "not json"],
    ])("migrates the cursor %s", async (before, after) => {
      const f = await fixture()
      f.db.exec("DROP TABLE drive_files")
      setCursor(f.db, before)
      f.db.exec(MIGRATIONS[22] ?? "")
      expect(getCursor(f.db, "drive", "files")?.cursor).toBe(after)
    })
  })
})

describe("Drive files that cannot be read", () => {
  const forbidden = (reason: string) => ({
    error: { code: 403, errors: [{ reason }] },
  })
  /** The fixture with every download of file "bad", the newest, answered by `answer`. */
  async function withRefusal(status: number, body: unknown) {
    const f = await fixture()
    const answer = { status, body }
    f.fake.files.set("bad", {
      ...one,
      id: "bad",
      name: "Zebra ledger",
      modifiedTime: "2026-06-01T00:00:00.000Z",
    })
    f.fake.files.set("two", two)
    let refused = 0
    const transport: DriveTransport = (request) => {
      const url = new URL(request.url)
      if (
        !url.pathname.endsWith("/files/bad") ||
        url.searchParams.get("alt") !== "media"
      )
        return f.fake.transport(request)
      refused += 1
      return Promise.resolve(
        new Response(JSON.stringify(answer.body), { status: answer.status })
      )
    }
    return {
      ...f,
      answer,
      refusals: () => refused,
      client: createDriveClient(transport),
    }
  }

  it("indexes a PDF it cannot parse by name and carries on", async () => {
    const f = await fixture()
    f.fake.files.set("bad", {
      id: "bad",
      name: "Zebra ledger",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("not a pdf"),
    })
    f.fake.files.set("two", two)
    expect(await syncDrive(f)).toMatchObject({ failed: 0, waiting: 0 })
    expect(refs(f.db)).toEqual(["bad", "two"])
    expect(search(f.db, { text: "zebra" }).map((hit) => hit.title)).toEqual([
      "Zebra ledger",
    ])
  })

  it.each([
    ["over the gate's size limit", 502, { reason: "body_limit" }],
    ["its owner made not downloadable", 403, forbidden("cannotDownloadFile")],
    ["too large to export", 403, forbidden("exportSizeLimitExceeded")],
  ])(
    "indexes a file %s by name and does not ask again",
    async (_what, status, body) => {
      const f = await withRefusal(status, body)
      expect(await syncDrive(f)).toMatchObject({ failed: 0, waiting: 0 })
      expect(search(f.db, { text: "zebra" })).toHaveLength(1)
      expect(search(f.db, { text: "second" })).toHaveLength(1)
      await syncDrive(f)
      expect(f.refusals()).toBe(1)
    }
  )

  it("leaves out a file deleted since it was listed", async () => {
    const f = await withRefusal(404, {})
    expect(await syncDrive(f)).toMatchObject({ failed: 0, waiting: 0 })
    expect(refs(f.db)).toEqual(["two"])
  })

  it.each([
    ["an answer it does not know", 403, forbidden("somethingNew")],
    ["a bad request", 400, {}],
    ["an upstream failure", 502, { reason: "upstream_failure" }],
  ])(
    "reads the other files past one that fails with %s",
    async (_what, status, body) => {
      const f = await withRefusal(status, body)
      expect(await syncDrive(f)).toMatchObject({ failed: 1, waiting: 1 })
      expect(search(f.db, { text: "second" })).toHaveLength(1)
      expect(search(f.db, { text: "zebra" })).toHaveLength(1)
      expect(saved(f.db)).toMatchObject({ phase: "changes", token: "end" })
      // The next ticks leave it alone.
      expect(await syncDrive(f)).toMatchObject({ read: 0, waiting: 1 })
    }
  )

  it("tries a failing file after 1 h, 6 h, 36 h and 9 days, then leaves it until it changes", async () => {
    const f = await withRefusal(403, forbidden("somethingNew"))
    let at = Date.parse(NOW)
    const tick = () => syncDrive({ ...f, now: () => at })
    await tick()
    for (const hours of [1, 6, 36, 216]) {
      at += hours * HOUR - 1
      expect(await tick()).toMatchObject({ read: 0, waiting: 1 })
      at += 1
      expect(await tick()).toMatchObject({ read: 1, failed: 1 })
    }
    expect(await tick()).toMatchObject({ waiting: 0 })
    at += 10_000 * HOUR
    expect(await tick()).toMatchObject({ read: 0 })
    expect(f.refusals()).toBe(5)

    f.fake.files.set("bad", { ...one, id: "bad", text: "fixedmarker" })
    f.fake.changes.set("end", {
      files: [{ ...one, id: "bad" }],
      newStartPageToken: "later",
    })
    f.answer.status = 200
    f.answer.body = "fixedmarker"
    expect(await tick()).toMatchObject({ read: 1, failed: 0, waiting: 0 })
    expect(countMatches(f.db, { text: "fixedmarker" })).toBe(1)
  })

  it("keeps the text it has while a new version cannot be read", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, { ...one, text: "oldmarker" })
    await syncDrive(f)
    f.fake.files.set(one.id, { ...one, text: "newmarker" })
    f.fake.changes.set("end", { files: [one], newStartPageToken: "later" })
    f.fake.failures.add("/drive/v3/files/one?")
    expect(await syncDrive(f)).toMatchObject({ failed: 1, waiting: 1 })
    expect(countMatches(f.db, { text: "oldmarker" })).toBe(1)
  })

  it.each([
    ["a rate limit", 403, forbidden("userRateLimitExceeded")],
    ["a 429 with no body", 429, undefined],
    ["the gate's back-off", 503, { reason: "connector_backoff" }],
    ["an open breaker", 503, { reason: "connector_open" }],
  ])(
    "stops at %s without holding it against the file",
    async (_what, status, body) => {
      const f = await withRefusal(status, body)
      expect(await syncDrive(f)).toMatchObject({
        read: 1,
        failed: 0,
        waiting: 2,
      })
      f.answer.status = 200
      f.answer.body = "zebra text"
      expect(await syncDrive(f)).toMatchObject({ read: 2, waiting: 0 })
    }
  )

  it("ends the run after three failures in a row", async () => {
    const f = await fixture()
    for (const id of ["a", "b", "c", "d", "e"])
      f.fake.files.set(id, { ...one, id })
    const client = createDriveClient((request) =>
      new URL(request.url).searchParams.get("alt") === "media"
        ? Promise.resolve(new Response("", { status: 500 }))
        : f.fake.transport(request)
    )
    expect(await syncDrive({ ...f, client })).toMatchObject({
      read: 3,
      failed: 3,
      waiting: 5,
    })
  })

  it("keeps what it stored when the day's budget runs out part-way", async () => {
    const f = await fixture()
    f.fake.files.set("newest", {
      ...one,
      id: "newest",
      modifiedTime: "2026-06-01T00:00:00.000Z",
    })
    f.fake.files.set("two", two)
    let downloads = 0
    const client = createDriveClient((request) => {
      const media = /\/files\/[^/]+(\/export)?$/.test(
        new URL(request.url).pathname
      )
      return media && ++downloads > 1
        ? Promise.resolve(
            Response.json({ reason: "daily_limit" }, { status: 429 })
          )
        : f.fake.transport(request)
    })
    await expect(syncDrive({ ...f, client })).rejects.toMatchObject({
      code: "daily_limit",
    })
    expect(refs(f.db)).toEqual(["newest"])
    expect(await syncDrive(f)).toMatchObject({ read: 1, waiting: 0 })
    expect(refs(f.db)).toEqual(["newest", "two"])
  })
})
