import type { DatabaseSync } from "node:sqlite"
import { DatabaseSync as Database } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ThingsClient } from "@eido/gate"
import { GateRequestError } from "@eido/gate"
import type { GateThingsTodoItem } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import {
  MIRA_CHAT,
  nameMira,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { sweepDeletedMessages } from "../connectors/messages/sync"
import { syncSimpleFin } from "../connectors/simplefin/sync"
import type { SimpleFinTransaction } from "../connectors/simplefin/client"
import {
  THINGS_LOOKUP_RETRY_MS,
  syncThingsTodos,
} from "../connectors/things/sync"
import { attachment, mail, sha } from "../context/context.test-support"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import { COPY_MARK, MIGRATIONS, openIndex, renewFeed } from "../index/schema"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { ingestUpload, removeUpload } from "../uploads/uploads"
import type { UploadDeps } from "../uploads/uploads"
import { sourcesOf } from "./areas"
import type { Backlog } from "./feed"
import {
  awaitItem,
  awaitedItems,
  changesAfter,
  feedId,
  forgetGoneDays,
  lastChange,
  placeOf,
  settleItem,
} from "./feed"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

const rows = (): { seq: number; area: string; key: string }[] =>
  db
    .prepare("SELECT seq, area, key FROM item_changes ORDER BY seq")
    .all()
    .map((row) => ({
      seq: Number(row["seq"]),
      area: String(row["area"]),
      key: String(row["key"]),
    }))

/** What `change` records, in order. */
async function recorded(change: () => unknown): Promise<string[]> {
  const before = lastChange(db)
  await change()
  return rows()
    .filter(({ seq }) => seq > before)
    .map(({ area, key }) => `${area} ${key}`)
}

const letter = (id: string, over: Partial<IndexedDocument> = {}) => ({
  ...mail({ id, date: "2030-01-05T08:00:00.000Z", body: `Note ${id}.` }),
  entityId,
  ...over,
})
const file = (
  id: string,
  ref: string,
  source = "drive",
  body = "Plans."
): IndexedDocument => ({
  sha256: sha(id),
  source,
  sourceRef: ref,
  mime: "text/plain",
  title: "Plans",
  body,
  entityId,
})
const head = (
  { source, sourceRef }: Pick<IndexedDocument, "source" | "sourceRef">,
  sha256: string | null
) => ({ source, sourceRef, sha256 })
const storeFiles = (
  documents: IndexedDocument[],
  heads = documents.map((one) => head(one, one.sha256))
) =>
  ingestBatch(db, {
    connector: "drive",
    stream: "files",
    documents,
    heads,
    nextCursor: "c",
  })

describe("what counts as changed", () => {
  it("is a new mail, once and without its attachments", async () => {
    const note = letter("a")
    const pdf = attachment("p", note.sourceRef, "Plan.")
    expect(
      await recorded(() => addDocs(db, [note, { ...pdf, entityId }]))
    ).toEqual([`email ${sha("a")}`])
    expect(await recorded(() => addDocs(db, [note]))).toEqual([])
    // Another stored copy of a mail is the same item.
    expect(
      await recorded(() =>
        addDocs(db, [letter("b", { sourceRef: note.sourceRef })])
      )
    ).toEqual([`email ${sha("a")}`])
    expect(rows()).toHaveLength(1)
  })

  it("is not the note that a mail was too large to index", async () => {
    expect(
      await recorded(() =>
        addDocs(db, [
          letter("s", {
            source: "proton",
            mime: "application/x-eido-proton-skipped",
          }),
        ])
      )
    ).toEqual([])
  })

  it.each(sourcesOf("docs"))(
    "is a file of %s that is new, has another version, or is gone",
    async (source) => {
      const [one, two] = [file("v1", "ref", source), file("v2", "ref", source)]
      const item = `docs ${sha("v1")}`
      expect(await recorded(() => storeFiles([one]))).toEqual([item])
      expect(await recorded(() => storeFiles([one]))).toEqual([])
      expect(await recorded(() => storeFiles([two]))).toEqual([item])
      expect(placeOf(db, "docs", sha("v1"))).toEqual({
        kind: "document",
        sha256: sha("v2"),
      })
      const gone = [head(one, null)]
      expect(await recorded(() => storeFiles([], gone))).toEqual([item])
      expect(await recorded(() => storeFiles([], gone))).toEqual([])
      expect(placeOf(db, "docs", sha("v1"))).toBeUndefined()
      expect(rows()).toHaveLength(1)
    }
  )

  it("is a file whose row in the index goes away", async () => {
    storeFiles([file("v1", "ref")])
    expect(await recorded(() => db.exec("DELETE FROM document_heads"))).toEqual(
      [`docs ${sha("v1")}`]
    )
  })

  it("is a file whose text was read later", async () => {
    const scan = { ...file("v1", "ref"), body: "" }
    storeFiles([scan])
    const read = {
      ...scan,
      body: "Plans.",
      pages: [{ page: 1, text: "Plans." }],
    }
    const item = `docs ${sha("v1")}`
    expect(await recorded(() => storeFiles([read]))).toEqual([item])
    expect(await recorded(() => storeFiles([read]))).toEqual([])
  })

  it("is an upload, one that is removed, and one that comes back", async () => {
    const bytes = new TextEncoder().encode("Plans.")
    const parser: UploadDeps["parser"] = {
      storeOriginal: () => ({ sha256: sha("up"), blobPath: "blobs/up" }),
      parseDocument: () =>
        Promise.resolve({
          ok: true,
          sha256: sha("up"),
          trust: "untrusted",
          text: "Plans.",
          pages: null,
          offsets: [],
        }),
    }
    const upload = () =>
      ingestUpload(
        { db, parser },
        { bytes, filename: "plans.txt", mime: "text/plain", entityId }
      )
    const item = [`docs ${sha("up")}`]
    expect(await recorded(upload)).toEqual(item)
    expect(await recorded(upload)).toEqual([])
    expect(await recorded(() => removeUpload(db, sha("up")))).toEqual(item)
    expect(await recorded(upload)).toEqual(item)
  })

  it("is a day of texts that got a text, an edit, or lost one", async () => {
    const first = text("g1", "2030-01-04T09:00:00Z", "Are you there?")
    const second = text("g2", "2030-01-04T10:00:00Z", "Hello?")
    const item = [`texts 2030-01-04 ${MIRA_CHAT}`]
    expect(
      await recorded(() => syncTexts(db, entityId, [first, second]))
    ).toEqual(item)
    expect(
      await recorded(() => syncTexts(db, entityId, [first, second]))
    ).toEqual([])
    const third = text("g3", "2030-01-04T11:00:00Z", "Never mind.")
    expect(await recorded(() => syncTexts(db, entityId, [third]))).toEqual(item)
    const edited = {
      ...first,
      content: { kind: "text" as const, text: "Are you home?" },
      editedAt: "2030-01-04T12:00:00Z",
    }
    expect(await recorded(() => syncTexts(db, entityId, [edited]))).toEqual(
      item
    )
    const unsent = { ...third, content: { kind: "unsent" as const } }
    expect(await recorded(() => syncTexts(db, entityId, [unsent]))).toEqual(
      item
    )
    // The owner deleted what is left, and then nothing of the day is.
    const client = {
      sync: () =>
        Promise.resolve({
          conversations: [MIRA_CHAT],
          choice: "a".repeat(64),
          messages: [],
          nextCursor: { rowid: 9, changedAt: "0" },
          more: false,
        }),
      present: () => Promise.resolve({ present: [] }),
    }
    expect(placeOf(db, "texts", `2030-01-04 ${MIRA_CHAT}`)).toBeDefined()
    expect(await recorded(() => sweepDeletedMessages({ db, client }))).toEqual(
      item
    )
    expect(placeOf(db, "texts", `2030-01-04 ${MIRA_CHAT}`)).toBeUndefined()
    expect(await recorded(() => sweepDeletedMessages({ db, client }))).toEqual(
      []
    )
    expect(rows()).toHaveLength(1)
  })

  it("invariant: says nothing of a conversation that leaves the owner's list, and lists it again when it is back", async () => {
    const texts = [
      text("g1", "2030-01-04T09:00:00Z", "One"),
      text("g2", "2030-01-05T09:00:00Z", "Two"),
    ]
    await syncTexts(db, entityId, texts)
    expect(await recorded(() => syncTexts(db, entityId, [], []))).toEqual([])
    expect(rows()).toEqual([])
    const back = await recorded(() => syncTexts(db, entityId, texts))
    expect(back.sort()).toEqual([
      `texts 2030-01-04 ${MIRA_CHAT}`,
      `texts 2030-01-05 ${MIRA_CHAT}`,
    ])
  })

  it("is every day of a conversation once the gate says who is in it, and not another name for them", async () => {
    await syncTexts(db, entityId, [text("g1", "2030-01-04T09:00:00Z", "One")])
    expect(await recorded(() => nameMira(db))).toEqual([
      `texts 2030-01-04 ${MIRA_CHAT}`,
    ])
    expect(await recorded(() => nameMira(db, "Mira Vale"))).toEqual([])
  })

  it("is a day whose facts went before its text", async () => {
    await syncTexts(db, entityId, [text("g1", "2030-01-04T09:00:00Z", "One")])
    expect(await recorded(() => db.exec("DELETE FROM message_facts"))).toEqual([
      `texts 2030-01-04 ${MIRA_CHAT}`,
    ])
  })

  it("is a transaction that is new or was corrected, and not one read again", async () => {
    db.prepare(
      "INSERT INTO accounts (id, connector, name, currency, entity_id) VALUES ('acc', 'simplefin', 'Everyday', 'USD', ?)"
    ).run(entityId)
    const read = (...transactions: SimpleFinTransaction[]) =>
      syncSimpleFin({
        db,
        now: () => Date.parse("2030-01-10T12:00:00Z"),
        client: {
          getAccounts: () =>
            Promise.resolve({
              accounts: [
                {
                  id: "acc",
                  name: "Everyday",
                  currency: "USD",
                  balance: "10.00",
                  balanceDate: undefined,
                  rejected: 0,
                  transactions,
                },
              ],
              errors: [],
              incomplete: false,
            }),
        },
      })
    const coffee: SimpleFinTransaction = {
      id: "t1",
      posted: Date.parse("2030-01-09T09:00:00Z") / 1000,
      amount: "-4.50",
      description: "Corner Cafe",
      pending: false,
      raw: { id: "t1" },
    }
    const rent = { ...coffee, id: "t2", amount: "-900.00" }
    expect(await recorded(() => read(coffee, rent))).toEqual([
      "money acc:t1",
      "money acc:t2",
    ])
    expect(await recorded(() => read(coffee, rent))).toEqual([])
    // Only what the bank sent beside it is another, which no item shows.
    expect(
      await recorded(() => read({ ...coffee, raw: { id: "t1", x: 1 } }, rent))
    ).toEqual([])
    expect(
      await recorded(() => read({ ...coffee, amount: "-5.50" }, rent))
    ).toEqual(["money acc:t1"])
    expect(placeOf(db, "money", "acc:t1")).toBeDefined()
    expect(
      await recorded(() =>
        db.exec("DELETE FROM transactions WHERE id = 'acc:t1'")
      )
    ).toEqual(["money acc:t1"])
    expect(placeOf(db, "money", "acc:t1")).toBeUndefined()
  })

  it("is a to-do that is new, differs in any way, or left Things", async () => {
    const todo: GateThingsTodoItem = {
      id: "todo-1",
      name: "Oil the hinges",
      status: "open",
      notes: "",
      tags: [],
      area: null,
      project: null,
      dueDate: null,
      activationDate: null,
      modificationDate: "2030-01-05",
      creationDate: "2030-01-05",
    }
    let things: GateThingsTodoItem[] = [todo]
    let byId: () => Promise<GateThingsTodoItem> = () =>
      Promise.reject(new GateRequestError(404, "not_found", "gone"))
    let at = Date.parse("2030-01-10T12:00:00Z")
    const client: ThingsClient = {
      listTodos: (list) => Promise.resolve(list === "Trash" ? [] : things),
      getItem: () => byId(),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve(entityId),
    }
    const sync = () => {
      at += THINGS_LOOKUP_RETRY_MS
      return syncThingsTodos({ db, client, entities, now: () => at })
    }
    const other = { ...todo, id: "todo-2", name: "Water the fern" }
    things = [todo, other]
    expect(await recorded(sync)).toEqual(["todos todo-1", "todos todo-2"])
    // The same to-do with its fields in another order is the same.
    things = [
      Object.fromEntries(Object.entries(todo).reverse()) as typeof todo,
      other,
    ]
    expect(await recorded(sync)).toEqual([])
    // Its project is in no document, and still makes a difference.
    things = [{ ...todo, project: "House" }, other]
    expect(await recorded(sync)).toEqual(["todos todo-1"])
    things = [{ ...todo, project: "House", name: "Oil the door" }, other]
    expect(await recorded(sync)).toEqual(["todos todo-1"])
    // Not found twice in a row: it is gone.
    things = [other]
    expect(await recorded(sync)).toEqual([])
    expect(await recorded(sync)).toEqual(["todos todo-1"])
    expect(await recorded(sync)).toEqual([])
    const state = () =>
      db
        .prepare(
          "SELECT gone, item_json ->> 'status' AS status FROM things_todo_now ORDER BY todo_id"
        )
        .all()
        .map((row) => ({ ...row }))
    expect(state()).toEqual([
      { gone: 1, status: "open" },
      { gone: 0, status: "open" },
    ])
    // One that comes back counts, and one that was canceled is still there to say so.
    things = [{ ...todo, project: "House", name: "Oil the door" }, other]
    expect(await recorded(sync)).toEqual(["todos todo-1"])
    things = things.slice(0, 1)
    byId = () => Promise.resolve({ ...other, status: "canceled" })
    expect(await recorded(sync)).toEqual(["todos todo-2"])
    expect(state()).toEqual([
      { gone: 0, status: "open" },
      { gone: 0, status: "canceled" },
    ])
  })

  it("is nothing when what stored it is undone", async () => {
    expect(
      await recorded(() =>
        expect(() =>
          ingestBatch(db, {
            connector: "gmail",
            stream: "INBOX",
            documents: [letter("a")],
            nextCursor: "c",
            beforeCommit: () => {
              throw new Error("no")
            },
          })
        ).toThrow("no")
      )
    ).toEqual([])
  })
})

describe("the list of changes", () => {
  it("moves an item to the end, and never uses a number again", () => {
    addDocs(db, [letter("a"), letter("b")])
    storeFiles([file("v1", "ref")])
    const [a, b, f] = rows()
    storeFiles([file("v2", "ref")])
    expect(rows().map(({ key }) => key)).toEqual([a?.key, b?.key, f?.key])
    expect(rows()[2]?.seq).toBeGreaterThan(f?.seq ?? Infinity)
  })

  it("is read an area at a time, in order, up to a change and a limit", () => {
    addDocs(db, [letter("a"), letter("b"), letter("c")])
    storeFiles([file("v1", "ref")])
    const read = (after: number, last: number, limit = 9) =>
      changesAfter(db, "email", after, last, limit).map(({ key }) => key)
    expect(read(0, 99)).toEqual([sha("a"), sha("b"), sha("c")])
    expect(read(1, 99)).toEqual([sha("b"), sha("c")])
    expect(read(0, 2)).toEqual([sha("a"), sha("b")])
    expect(read(0, 99, 1)).toEqual([sha("a")])
  })

  it("passes over old items of the window without losing newer ones or what is gone", async () => {
    addDocs(db, [
      letter("old", { occurredAt: "2029-11-01T08:00:00.000Z" }),
      letter("new", { occurredAt: "2030-01-05T08:00:00.000Z" }),
    ])
    storeFiles([
      { ...file("f1", "r1"), occurredAt: "2029-11-01T08:00:00.000Z" },
      { ...file("f2", "r2"), occurredAt: "2030-01-05T08:00:00.000Z" },
      { ...file("f3", "r3"), occurredAt: "2029-11-01T08:00:00.000Z" },
    ])
    storeFiles([], [head(file("f3", "r3"), null)])
    await syncTexts(db, entityId, [
      text("g1", "2029-11-01T09:00:00Z", "One"),
      text("g2", "2030-01-05T09:00:00Z", "Two"),
    ])
    db.exec(`INSERT INTO accounts (id, connector, name, currency) VALUES ('acc', 'simplefin', 'Everyday', 'USD');
      INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
      SELECT id, 'acc', (SELECT min(id) FROM entities), at, -100, 'USD', 'Cafe', '{}', at
      FROM (SELECT 't-old' AS id, '2029-11-01T00:00:00.000Z' AS at UNION ALL SELECT 't-new', '2030-01-05T00:00:00.000Z')`)
    const last = lastChange(db)
    const read = (
      area: "email" | "docs" | "texts" | "money",
      upTo: number,
      sources: Backlog["sources"] = []
    ) =>
      changesAfter(db, area, 0, last, 9, {
        upTo,
        since: "2030-01-01T00:00:00.000Z",
        sources,
      }).map(({ key }) => key)
    expect(read("email", last)).toEqual([sha("new")])
    expect(read("docs", last)).toEqual([sha("f2"), sha("f3")])
    expect(read("texts", last)).toEqual([`2030-01-05 ${MIRA_CHAT}`])
    expect(read("money", last)).toEqual(["t-new"])
    // After the window an item counts however old it is.
    expect(read("email", 0)).toEqual([sha("old"), sha("new")])
    // Each source has a place of its own.
    const first = [{ source: "drive", upTo: last }]
    expect(read("docs", 0, first)).toEqual([sha("f2"), sha("f3")])
    expect(
      read("docs", 0, [{ source: "proton-drive", upTo: last }])
    ).toHaveLength(3)
    expect(read("money", 0, [{ source: "simplefin", upTo: last }])).toEqual([
      "t-new",
    ])
  })

  it("counts an awaited item as changed once more when it is ready, and only once", () => {
    addDocs(db, [letter("a"), letter("b")])
    awaitItem(db, "email", sha("a"))
    awaitItem(db, "email", sha("a"))
    awaitItem(db, "email", sha("b"))
    expect(awaitedItems(db)).toEqual([
      { area: "email", key: sha("a") },
      { area: "email", key: sha("b") },
    ])
    const keys = () => rows().map(({ key }) => key)
    settleItem(db, "email", sha("a"), true)
    expect(keys()).toEqual([sha("b"), sha("a")])
    const last = lastChange(db)
    settleItem(db, "email", sha("a"), true)
    settleItem(db, "email", sha("b"), false)
    expect(lastChange(db)).toBe(last)
    expect(awaitedItems(db)).toEqual([])
  })

  it("forgets days of texts long gone, without using their numbers again", async () => {
    const texts = [
      text("g1", "2029-09-01T09:00:00Z", "Gone"),
      text("g2", "2029-09-02T09:00:00Z", "Kept"),
      text("g3", "2030-01-05T09:00:00Z", "Gone lately"),
    ]
    await syncTexts(db, entityId, texts)
    await syncTexts(
      db,
      entityId,
      texts
        .filter(({ guid }) => guid !== "g2")
        .map((one) => ({ ...one, content: { kind: "unsent" as const } }))
    )
    const last = lastChange(db)
    forgetGoneDays(db, "2029-10-12")
    expect(rows().map(({ key }) => key)).toEqual([
      `2029-09-02 ${MIRA_CHAT}`,
      `2030-01-05 ${MIRA_CHAT}`,
    ])
    db.exec("DELETE FROM item_changes")
    expect(lastChange(db)).toBe(last)
    addDocs(db, [letter("a")])
    expect(lastChange(db)).toBe(last + 1)
  })

  it("has a name of its own in every database, and another once renewed", () => {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u
    const name = feedId(db)
    expect(name).toMatch(uuid)
    const another = openIndex(":memory:")
    expect(feedId(another)).toMatch(uuid)
    expect(feedId(another)).not.toBe(name)
    another.close()
    const renewed = renewFeed(db)
    expect(renewed).not.toBe(name)
    expect(feedId(db)).toBe(renewed)
  })

  it("has another name in a copy out of a backup, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-feed-"))
    const path = join(dir, "eido-data.db")
    try {
      const live = openIndex(path)
      const name = feedId(live)
      live.close()
      const nameNow = (): string => {
        const opened = openIndex(path)
        const found = feedId(opened)
        opened.close()
        return found
      }
      expect(nameNow()).toBe(name)
      const copy = new Database(path)
      copy.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
      copy.close()
      const restored = nameNow()
      expect(restored).not.toBe(name)
      expect(nameNow()).toBe(restored)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("starts with what is stored, oldest first, one row for each item", () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-feed-"))
    try {
      const path = join(dir, "t.db")
      const old = new Database(path)
      for (const migration of MIGRATIONS.slice(0, 28)) old.exec(migration)
      old.exec("PRAGMA user_version = 28")
      const doc = old.prepare(
        "INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES (?, ?, ?, ?, '2030-01-09T00:00:00.000Z')"
      )
      const body = old.prepare(
        "INSERT INTO document_text (sha256, body, occurred_at, attachment_of) VALUES (?, 'x', ?, ?)"
      )
      const put = (
        id: string,
        source: string,
        ref: string,
        at: string | null,
        of: string | null = null
      ) => {
        doc.run(
          id,
          source,
          ref,
          source === "gmail" || source === "proton"
            ? "message/rfc822"
            : "text/plain"
        )
        body.run(id, at, of)
      }
      put("m2", "gmail", "r2", "2030-01-06T08:00:00.000Z")
      put("m1", "proton", "r1", "2030-01-02T08:00:00.000Z")
      put("m1-again", "proton", "r1", "2030-01-02T08:00:00.000Z")
      put("att", "gmail", "r2#0", null, "r2")
      put("f-v1", "drive", "f", null)
      put("f-v2", "drive", "f", "2030-01-03T08:00:00.000Z")
      put("f-gone", "drive", "g", null)
      put("t1", "messages", "g1", "2030-01-04T08:00:00Z")
      put("t2", "messages", "g2", "2030-01-04T09:00:00Z")
      put("event", "apple-eventkit", "e", "2030-01-01T08:00:00Z")
      old.exec(`
        INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES
          ('drive', 'f', 'f-v2', 'now'), ('drive', 'g', NULL, 'now'),
          ('apple-eventkit', 'e', 'event', 'now');
        INSERT INTO message_facts (sha256, guid, chat, service, from_me, attachments_json) VALUES
          ('t1', 'g1', 'c1', 'iMessage', 0, '[]'), ('t2', 'g2', 'c1', 'iMessage', 0, '[]');
        INSERT INTO entities (id, kind, name, tag, created_at) VALUES ('e', 'personal', 'Test', 'ME', 'now');
        INSERT INTO accounts (id, connector, name, currency) VALUES ('acc', 'simplefin', 'Everyday', 'USD');
        INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
          VALUES ('x1', 'acc', 'e', '2030-01-05T00:00:00.000Z', -100, 'USD', 'Cafe', '{}', 'now');
        INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES
          ('simplefin', 'transactions', '1', '2030-01-09T00:00:00.000Z'), ('gmail', 'INBOX', '{}', 'now')`)
      old.close()
      db = openIndex(path)
      expect(rows().map(({ area, key }) => `${area} ${key}`)).toEqual([
        "email m1",
        "docs f-v1",
        "texts 2030-01-04 c1",
        "money x1",
        "email m2",
      ])
      // SimpleFIN is read a few times a day, so its last read still counts.
      expect(
        db
          .prepare(
            "SELECT connector, synced_at, caught_up, first_seq FROM sync_runs"
          )
          .all()
          .map((row) => ({ ...row }))
      ).toEqual([
        {
          connector: "simplefin",
          synced_at: "2030-01-09T00:00:00.000Z",
          caught_up: 1,
          first_seq: 5,
        },
      ])
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
