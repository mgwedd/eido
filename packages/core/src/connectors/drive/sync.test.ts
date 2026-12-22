import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { countMatches, getCursor, search } from "../../index/index"
import { countSearched } from "../../ask/ask"
import { packEntry } from "../../context/assemble"
import { openDataDb } from "../../ledger/db"
import { createProfileStore } from "../../profile/store"
import { EntityRequiredError } from "../ingest-entity"
import { createDriveClient } from "./client"
import { fakeDrive } from "./fake-drive.test-support"
import { syncDrive } from "./sync"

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
  }
}
function documents(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT source_ref, entity_id FROM documents WHERE source = 'drive' ORDER BY source_ref"
    )
    .all()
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

describe("Drive sync cursor", () => {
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
    expect(
      f.db
        .prepare("SELECT count(*) AS n FROM documents WHERE source_ref = 'one'")
        .get()?.["n"]
    ).toBe(2)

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

  it("applies the last change for a file without fetching a removed file", async () => {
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
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"after-remove"}'
    )
    expect(
      f.fake.requests.filter(
        (request) => request.path === "/drive/v3/files/one"
      )
    ).toHaveLength(2)
  })

  it("resumes listing after a failed page, then replays changes without duplicate documents", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    f.fake.failures.add("/drive/v3/files?1")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"list","token":"start","page":"1"}'
    )
    expect(documents(f.db)).toEqual([
      { source_ref: "one", entity_id: f.entity.id },
    ])
    f.fake.changes.set("start", {
      files: [one, two],
      removed: ["removed"],
      newStartPageToken: "end",
    })
    expect(await syncDrive(f)).toEqual({ inserted: 1, skipped: 2 })
    expect(documents(f.db)).toEqual([
      { source_ref: "one", entity_id: f.entity.id },
      { source_ref: "two", entity_id: f.entity.id },
    ])
    expect(
      f.fake.requests.filter((request) =>
        request.path.endsWith("startPageToken")
      )
    ).toHaveLength(1)
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"end"}'
    )
    f.fake.changes.set("end", { files: [one, two], newStartPageToken: "later" })
    expect(await syncDrive(f)).toEqual({ inserted: 0, skipped: 2 })
    expect(documents(f.db).map((row) => row["source_ref"])).toEqual([
      "one",
      "two",
    ])
  })
  it("commits each changes page and resumes the next page after failure", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    f.db
      .prepare(
        "INSERT INTO cursors(connector,stream,cursor,updated_at) VALUES ('drive','files',?,?)"
      )
      .run('{"phase":"changes","token":"start"}', new Date().toISOString())
    f.fake.changes.set("start", { files: [one], nextPageToken: "page2" })
    f.fake.changes.set("page2", { files: [two], newStartPageToken: "end" })
    f.fake.failures.add("/drive/v3/changes?page2")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"page2"}'
    )
    expect(countMatches(f.db, { text: "First" })).toBe(1)
    expect(countMatches(f.db, { text: "Second" })).toBe(0)
    expect(await syncDrive(f)).toEqual({ inserted: 1, skipped: 0 })
    expect(countMatches(f.db, { text: "Second" })).toBe(1)
    expect(documents(f.db).map((row) => row["source_ref"])).toEqual([
      "one",
      "two",
    ])
    expect(
      f.fake.requests.filter(
        (request) =>
          request.path === "/drive/v3/changes" &&
          request.query.get("pageToken") === "start"
      )
    ).toHaveLength(1)
  })
  it("captures a document added between initial listing and changes polling", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.changes.set("start", { files: [two], newStartPageToken: "end" })
    const client = createDriveClient((request) => {
      if (new URL(request.url).pathname === "/drive/v3/changes")
        f.fake.files.set(two.id, two)
      return f.fake.transport(request)
    })
    expect(await syncDrive({ ...f, client })).toEqual({
      inserted: 2,
      skipped: 0,
    })
    expect(f.fake.requests[0]?.path).toBe("/drive/v3/changes/startPageToken")
    expect(documents(f.db).map((row) => row["source_ref"])).toEqual([
      "one",
      "two",
    ])
  })
  it("does not advance a page when document retrieval fails", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.failures.add("/drive/v3/files/one?")
    await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
    expect(documents(f.db)).toEqual([])
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"list","token":"start"}'
    )
    expect(await syncDrive(f)).toEqual({ inserted: 1, skipped: 0 })
  })
  it("hands each committed page's documents to onIngested, and none for a page that stored nothing new", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    const pages: string[][] = []
    const onIngested = (docs: readonly { sourceRef: string }[]) =>
      pages.push(docs.map((doc) => doc.sourceRef))
    await syncDrive({ ...f, onIngested })
    expect(pages).toEqual([["one"], ["two"]])

    pages.length = 0
    f.fake.changes.set("start", { files: [one], newStartPageToken: "end" })
    await syncDrive({ ...f, onIngested })
    expect(pages).toEqual([])
  })
  it("skips unsupported formats, inherits the default entity, and refuses missing entities", async () => {
    const f = await fixture()
    f.fake.files.set("binary", {
      id: "binary",
      name: "Image",
      mimeType: "image/png",
    })
    f.fake.files.set(one.id, one)
    await f.profile.unassignAccount("drive", "owner@example.invalid")
    await f.profile.setDefaultEntityId(f.entity.id)
    expect(await syncDrive(f)).toEqual({ inserted: 1, skipped: 1 })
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
  it("recovers when the saved changes token has expired, re-listing without duplicating indexed documents", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    f.fake.files.set(two.id, two)
    expect(await syncDrive(f)).toEqual({ inserted: 2, skipped: 0 })
    const rows = () =>
      f.db
        .prepare(
          "SELECT sha256, source_ref FROM documents WHERE source = 'drive' ORDER BY source_ref"
        )
        .all()
    const before = rows()
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"end"}'
    )

    f.fake.files.set("three", {
      id: "three",
      name: "Third",
      mimeType: "text/plain",
      text: "Third body",
    })
    f.fake.expired.add("end")
    f.fake.changes.set("start", { newStartPageToken: "fresh" })
    expect(await syncDrive(f)).toEqual({ inserted: 1, skipped: 2 })

    expect(rows().map((row) => row["source_ref"])).toEqual([
      "one",
      "three",
      "two",
    ])
    expect(rows().filter((row) => row["source_ref"] !== "three")).toEqual(
      before
    )
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"fresh"}'
    )
    expect(
      f.fake.requests.filter((request) =>
        request.path.endsWith("startPageToken")
      )
    ).toHaveLength(2)
  })
  describe("a file removed while the changes token was expired", () => {
    const three = {
      id: "three",
      name: "Third",
      mimeType: "text/plain",
      text: "Third body",
    }
    const heads = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT source_ref, sha256 IS NOT NULL AS live FROM document_heads WHERE source = 'drive' ORDER BY source_ref"
        )
        .all()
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
    it("leaves the file's document out of the index and the others untouched", async () => {
      const f = await threeIndexed()
      const shaOf = (ref: string) =>
        f.db
          .prepare("SELECT sha256 FROM document_heads WHERE source_ref = ?")
          .get(ref)?.["sha256"]
      const shas = { one: shaOf("one"), three: shaOf("three") }
      f.fake.files.delete(two.id)
      expect(await syncDrive(f)).toEqual({ inserted: 0, skipped: 2 })
      expect(countMatches(f.db, { text: "twomarker" })).toBe(0)
      expect(search(f.db, { text: "twomarker" })).toEqual([])
      expect(countMatches(f.db, { text: "onemarker" })).toBe(1)
      expect(countMatches(f.db, { text: "threemarker" })).toBe(1)
      expect(heads(f.db)).toEqual([
        { source_ref: "one", live: 1 },
        { source_ref: "three", live: 1 },
        { source_ref: "two", live: 0 },
      ])
      expect({ one: shaOf("one"), three: shaOf("three") }).toEqual(shas)
      expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
        '{"phase":"changes","token":"fresh"}'
      )
    })
    it("removes it when the listing was interrupted and resumed in a later run", async () => {
      const f = await threeIndexed()
      f.fake.files.delete(one.id)
      f.fake.failures.add("/drive/v3/files?1")
      await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
      expect(heads(f.db).filter((row) => row["live"] === 0)).toEqual([])
      expect(await syncDrive(f)).toEqual({ inserted: 0, skipped: 1 })
      expect(countMatches(f.db, { text: "onemarker" })).toBe(0)
      expect(countMatches(f.db, { text: "twomarker" })).toBe(1)
      expect(countMatches(f.db, { text: "threemarker" })).toBe(1)
    })
    it("keeps a file that was removed and restored by a later changes feed", async () => {
      const f = await threeIndexed()
      f.fake.files.delete(two.id)
      await syncDrive(f)
      f.fake.files.set(two.id, { ...two, text: "twomarker" })
      f.fake.changes.set("fresh", { files: [two], newStartPageToken: "later" })
      await syncDrive(f)
      expect(countMatches(f.db, { text: "twomarker" })).toBe(1)
    })
    it("does not remove anything on an ordinary first listing or a healthy changes run", async () => {
      const f = await fixture()
      f.fake.files.set(one.id, one)
      await syncDrive(f)
      f.fake.files.delete(one.id)
      expect(await syncDrive(f)).toEqual({ inserted: 0, skipped: 0 })
      expect(documents(f.db)).toHaveLength(1)
      expect(countMatches(f.db, { text: "First" })).toBe(1)
    })
  })
  it("persists the dropped cursor and gives up when the fresh token also expires in the same run", async () => {
    const f = await fixture()
    f.fake.files.set(one.id, one)
    await syncDrive(f)
    f.fake.expired.add("end")
    f.fake.expired.add("start")
    await expect(syncDrive(f)).rejects.toMatchObject({
      code: "cursor_expired",
    })
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"start"}'
    )
    expect(
      f.fake.requests.filter((request) =>
        request.path.endsWith("startPageToken")
      )
    ).toHaveLength(2)
    expect(documents(f.db)).toEqual([
      { source_ref: "one", entity_id: f.entity.id },
    ])
  })
  it.each([
    "{}",
    '{"phase":"changes","token":1}',
    '{"phase":"list","token":"x","page":1}',
    '{"phase":"list","token":"x","reconcileSince":1}',
  ])("refuses corrupt stored cursor %s", async (value) => {
    const f = await fixture()
    f.db
      .prepare(
        "INSERT INTO cursors(connector,stream,cursor,updated_at) VALUES ('drive','files',?,?)"
      )
      .run(value, new Date().toISOString())
    await expect(syncDrive(f)).rejects.toMatchObject({
      code: "invalid_response",
    })
    expect(f.fake.requests).toEqual([])
  })
})

describe("Drive files that cannot be read", () => {
  /** The fixture with every content read of file "bad" answered by `answer`. */
  async function withRefusal(status: number, body: unknown) {
    const f = await fixture()
    f.fake.files.set("bad", { ...one, id: "bad", name: "Zebra ledger" })
    f.fake.files.set("two", two)
    return {
      ...f,
      client: createDriveClient((request) => {
        const url = new URL(request.url)
        return url.pathname.endsWith("/files/bad") &&
          url.searchParams.get("alt") === "media"
          ? Promise.resolve(new Response(JSON.stringify(body), { status }))
          : f.fake.transport(request)
      }),
    }
  }
  const forbidden = (reason: string) => ({
    error: { code: 403, errors: [{ reason }] },
  })

  it("indexes a PDF it cannot parse by name and carries on", async () => {
    const f = await fixture()
    f.fake.files.set("bad", {
      id: "bad",
      name: "Zebra ledger",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("not a pdf"),
    })
    f.fake.files.set("two", two)
    await syncDrive(f)
    expect(documents(f.db).map((row) => row["source_ref"])).toEqual([
      "bad",
      "two",
    ])
    expect(search(f.db, { text: "zebra" }).map((hit) => hit.title)).toEqual([
      "Zebra ledger",
    ])
    expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
      '{"phase":"changes","token":"end"}'
    )
  })
  it.each([
    ["over the gate's size limit", 502, { reason: "body_limit" }],
    ["its owner made not downloadable", 403, forbidden("cannotDownloadFile")],
    ["too large to export", 403, forbidden("exportSizeLimitExceeded")],
  ])("indexes a file %s by name", async (_what, status, body) => {
    const f = await withRefusal(status, body)
    await syncDrive(f)
    expect(search(f.db, { text: "zebra" })).toHaveLength(1)
    expect(search(f.db, { text: "second" })).toHaveLength(1)
  })
  it("leaves out a file deleted since it was listed", async () => {
    const f = await withRefusal(404, {})
    await syncDrive(f)
    expect(documents(f.db).map((row) => row["source_ref"])).toEqual(["two"])
  })
  it.each([
    ["an upstream failure", 502, { reason: "upstream_failure" }],
    ["a rate limit", 403, forbidden("userRateLimitExceeded")],
  ])(
    "stops the run on %s and keeps the cursor",
    async (_what, status, body) => {
      const f = await withRefusal(status, body)
      await expect(syncDrive(f)).rejects.toMatchObject({ code: "read_failed" })
      expect(getCursor(f.db, "drive", "files")?.cursor).toBe(
        '{"phase":"list","token":"start"}'
      )
    }
  )
})
