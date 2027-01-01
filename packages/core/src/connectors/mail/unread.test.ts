import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { findPasswords } from "../../access/passwords"
import { lastChange } from "../../access/feed"
import { getDocumentType, setDocumentType } from "../../index/document-type"
import { search } from "../../index/index"
import type { IndexedDocument } from "../../index/index"
import { openDataDb } from "../../ledger/db"
import { insertLinks, linksFor } from "../../ledger/store"
import { createProfileStore } from "../../profile/store"
import { createGmailClient } from "../gmail/client"
import { resolveGmailConfig } from "../gmail/config"
import { createFakeGmail, rfc822 } from "../gmail/fake-gmail.test-support"
import type { FakeGmail } from "../gmail/fake-gmail.test-support"
import { syncGmail } from "../gmail/sync"
import type { IngestAccount } from "../ingest-entity"
import { resolveConfig } from "../proton/config"
import {
  MemorySource,
  plainMessage,
  raw,
} from "../proton/memory-source.test-support"
import type { Entry } from "../proton/memory-source.test-support"
import { syncProton } from "../proton/sync"
import type * as Parse from "./parse"
import { sharedRef } from "./source-ref"

/** The parser as it is, or an earlier one that gives up on any message that `fails` names. */
const parser = vi.hoisted(() => ({
  version: "one",
  fails: (text: string): boolean => text !== "",
}))

vi.mock("./parse", async (original) => {
  const actual = await original<typeof Parse>()
  return {
    ...actual,
    get MAIL_PARSER() {
      return parser.version
    },
    readMessage: (
      content: Uint8Array,
      options?: Parameters<typeof actual.readMessage>[1]
    ) =>
      actual.readMessage(
        content,
        parser.fails(Buffer.from(content).toString("latin1"))
          ? { maxHeadersSize: 1 }
          : options
      ),
  }
})

const ACCOUNT = "owner@example.com"
const UNREAD = "application/x-eido-mail-not-read"

let db: DatabaseSync
let gmail: FakeGmail
let source: MemorySource
let account: IngestAccount
let entityId: string
let ingested: string[]

beforeEach(async () => {
  parser.version = "one"
  parser.fails = () => true
  db = openDataDb(":memory:")
  gmail = createFakeGmail()
  source = new MemorySource()
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.setDefaultEntityId(entity.id)
  entityId = entity.id
  account = { accountRef: ACCOUNT, entities: profile }
  ingested = []
})

/** An update of eido, whose parser gives up only where `fails` says. */
function update(version: string, fails: (text: string) => boolean): void {
  parser.version = version
  parser.fails = fails
}

const onIngested = (documents: readonly IndexedDocument[]): void => {
  ingested.push(...documents.map((one) => one.sourceRef))
}

const syncG = () =>
  syncGmail(
    db,
    createGmailClient(gmail.transport),
    resolveGmailConfig({ labels: ["INBOX"] }),
    account,
    { onIngested }
  )

/** The messages that were fetched whole since the last call, by their Gmail id. */
const fetched = (): string[] =>
  gmail.requests
    .splice(0)
    .map(({ url }) => /\/messages\/([^/?]+)\?/.exec(url)?.[1])
    .filter((id) => id !== undefined)

const syncP = (folders: string[]) =>
  syncProton(
    db,
    source,
    resolveConfig({ username: ACCOUNT, folders }),
    account.entities,
    { onIngested }
  )

const bodies = (): Record<string, string> =>
  Object.fromEntries(
    db
      .prepare(
        "SELECT source_ref, mime, body FROM documents JOIN document_text USING (sha256)"
      )
      .all()
      .map((row) => [
        String(row["source_ref"]),
        row["mime"] === UNREAD ? "unread" : String(row["body"]),
      ])
  )

const idOf = (ref: string): string =>
  String(
    db.prepare("SELECT sha256 FROM documents WHERE source_ref = ?").get(ref)?.[
      "sha256"
    ]
  )

function letter(id: string, body = `Body of ${id}`): void {
  gmail.add({
    id,
    threadId: `th-${id}`,
    labelIds: ["INBOX"],
    raw: rfc822({
      messageId: `${id}@mail.example.com`,
      subject: `About ${id}`,
      body,
    }),
  })
}

describe("Gmail", () => {
  test("after an update a mail is read whole, and stays the document it was", async () => {
    letter("gm-0")
    gmail.add({
      id: "gm-1",
      threadId: "th-1",
      labelIds: ["INBOX"],
      raw: rfc822({
        above: [
          "Received: from mail.example.com by mx.google.com with ESMTPS; Mon, 5 Oct 2026 10:00:00 +0000",
          "Authentication-Results: mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=ada@example.com; dmarc=pass header.from=example.com",
        ],
        messageId: "1@mail.example.com",
        subject: "The boiler",
        body: "The plumber comes on Friday. My password is: Tr0ub4dor&3x",
        attachment: {
          filename: "notes.txt",
          mime: "text/plain",
          content: "Bring the zirconium valve",
        },
      }),
    })
    parser.fails = (text) => text.includes("boiler")
    await syncG()
    const id = idOf("gm-1")
    expect(bodies()["gm-1"]).toBe("unread")
    const document = () =>
      db
        .prepare(
          "SELECT rowid, sha256, source, source_ref, entity_id, ingested_at FROM documents WHERE sha256 = ?"
        )
        .get(id)
    const before = document()
    // What the owner, and what a model, made of it.
    await setDocumentType(db, id, { type: "Quote", source: "user" })
    db.exec(`
      INSERT INTO collections (id, name, created_at) VALUES ('c1', 'House', 'now');
      INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('c1', '${id}', 'now');
      INSERT INTO access_items (item, version, made_at) VALUES ('email gm-1', '${id}', 'now');
      INSERT INTO access_sources (sha256, item) VALUES ('${id}', 'email gm-1');
    `)
    const link = {
      src: `doc:${id}`,
      dst: `doc:${idOf("gm-0")}`,
      kind: "references",
      confidence: 1,
      origin: "header:references",
    } as const
    await insertLinks(db, [link])
    await findPasswords(db, new AbortController().signal)
    const listed = lastChange(db)
    ingested = []
    fetched()

    update("two", () => false)
    await syncG()

    expect(fetched()).toEqual(["gm-1"])
    expect(bodies()).toEqual({
      "gm-0": "Body of gm-0",
      "gm-1": "The plumber comes on Friday. My password is: Tr0ub4dor&3x",
      "gm-1#0": "Bring the zirconium valve",
    })
    expect(document()).toEqual(before)
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    expect(getDocumentType(db, id)).toMatchObject({
      type: "Quote",
      source: "user",
    })
    expect(
      search(db, { text: "plumber", collectionId: "c1" }).map((h) => h.sha256)
    ).toEqual([id])
    expect(linksFor(db, `doc:${id}`)).toEqual([link])
    // The words that stood in for its text are not found any more, and its attachment is.
    expect(search(db, { text: "could", fuzzy: false })).toEqual([])
    expect(search(db, { text: "zirconium" })).toMatchObject([
      { sourceRef: "gm-1#0" },
    ])
    expect(
      db
        .prepare("SELECT entity_id FROM documents WHERE source_ref = 'gm-1#0'")
        .get()?.["entity_id"]
    ).toBe(entityId)
    // All of its headers were there now, so Google's word for its sender counts.
    expect(
      db.prepare("SELECT vouched FROM mail_checks WHERE sha256 = ?").get(id)
    ).toEqual({ vouched: 1 })
    // Everything that reads new mail gets it.
    expect(ingested).toEqual(["gm-1", "gm-1#0"])
    expect(await findPasswords(db, new AbortController().signal)).toBe(1)
    expect(db.prepare("SELECT item FROM access_items").all()).toEqual([])
    // Whoever was given it before gets it again, and to anyone else it is no news.
    const row = db
      .prepare("SELECT seq, changed_at FROM item_changes WHERE key = ?")
      .get(id)
    expect(Number(row?.["seq"])).toBeGreaterThan(listed)
    expect(Number(row?.["changed_at"])).toBeLessThanOrEqual(listed)

    await syncG()
    expect(fetched()).toEqual([])
  })

  test("while the parser stays the same nothing is read again, new or old", async () => {
    letter("gm-1")
    await syncG()
    letter("gm-2")
    await syncG()
    fetched()
    await syncG()
    expect(fetched()).toEqual([])
    expect(bodies()).toEqual({ "gm-1": "unread", "gm-2": "unread" })
  })

  test("one that fails again waits for the next update", async () => {
    letter("gm-1")
    await syncG()
    fetched()
    update("two", () => true)
    // It cannot read this one either, and has now tried.
    letter("gm-2")
    await syncG()
    await syncG()
    expect(fetched().sort()).toEqual(["gm-1", "gm-2"])
    update("three", (text) => text.includes("gm-2"))
    await syncG()
    await syncG()
    expect(fetched()).toEqual(["gm-2", "gm-1"])
    expect(bodies()).toEqual({ "gm-1": "Body of gm-1", "gm-2": "unread" })
  })

  test("one that is gone is asked for once and stays known by its headers", async () => {
    letter("gm-1")
    letter("gm-2")
    await syncG()
    gmail.remove("gm-2")
    fetched()
    update("two", () => false)
    await syncG()
    await syncG()
    expect(fetched()).toEqual(["gm-1", "gm-2"])
    expect(bodies()).toEqual({ "gm-1": "Body of gm-1", "gm-2": "unread" })
  })

  test("a read that is cut off goes on where it was, and does not fail the sync", async () => {
    for (const id of ["gm-1", "gm-2", "gm-3"]) letter(id)
    await syncG()
    fetched()
    update("two", (text) => text.includes("gm-1"))
    gmail.failOnce(
      (url) => url.pathname.endsWith("/messages/gm-2"),
      () => new Response("{}", { status: 503 })
    )
    await syncG()
    expect(fetched()).toEqual(["gm-1", "gm-2"])
    await syncG()
    expect(fetched()).toEqual(["gm-2", "gm-3"])
    expect(bodies()).toEqual({
      "gm-1": "unread",
      "gm-2": "Body of gm-2",
      "gm-3": "Body of gm-3",
    })
  })

  test("one sync reads twenty of them, the last stored first", async () => {
    const ids = Array.from(
      { length: 23 },
      (_, i) => `gm-${String(i).padStart(2, "0")}`
    )
    for (const id of ids) {
      letter(id)
      await syncG()
    }
    fetched()
    update("two", () => false)
    await syncG()
    expect(fetched()).toEqual(ids.slice(3).reverse())
    await syncG()
    expect(fetched()).toEqual(["gm-02", "gm-01", "gm-00"])
  })

  test("only mail that could not be read can be taken out, and not for good", async () => {
    letter("gm-1")
    letter("gm-2")
    parser.fails = (text) => text.includes("gm-2")
    await syncG()
    for (const table of ["documents", "document_text", "mail_addresses"])
      expect(() =>
        db.prepare(`DELETE FROM ${table} WHERE sha256 = ?`).run(idOf("gm-1"))
      ).toThrow(/immutable/)
    expect(() =>
      db.prepare("DELETE FROM documents WHERE sha256 = ?").run(idOf("gm-2"))
    ).toThrow(/FOREIGN KEY/)
  })
})

/** Puts messages in a folder, and in the list of who and where that goes with it. */
function folder(
  name: string,
  uidValidity: string,
  messages: { uid: number; raw: Uint8Array; id?: string }[]
): void {
  source.addFolder(name, uidValidity, messages)
  source.entries.set(name, {
    uidValidity,
    entries: messages.map(({ uid, id }) => entry(uid, id)),
  })
}

const entry = (uid: number, id?: string): Entry => ({
  uid,
  id: null,
  messageId: id === undefined ? null : `<${id}@example.com>`,
  from: "ada@example.com",
  date: null,
  seen: true,
  starred: false,
})

/** What a second mail with the Message-ID of "a" is stored under. */
const sharedAs = (bytes: Uint8Array): string =>
  sharedRef("<a@example.com>", createHash("sha256").update(bytes).digest("hex"))

/** What was asked of Proton since the last call, without the calls of any sync. */
const asked = (): string[] =>
  source.calls.splice(0).filter((call) => /^(listEntries|fetchRaw)/.test(call))

describe("Proton", () => {
  test("a mail is found by its Message-ID, and only the same bytes are taken for it", async () => {
    const forged = plainMessage("a", { body: "Send the money here" })
    folder("INBOX", "7", [
      { uid: 1, id: "a", raw: plainMessage("a", { body: "Lunch at noon" }) },
      { uid: 2, id: "b", raw: plainMessage("b") },
    ])
    parser.fails = (text) => text.includes("Lunch")
    await syncP(["INBOX"])
    folder("INBOX", "7", [
      { uid: 2, id: "b", raw: plainMessage("b") },
      { uid: 3, id: "a", raw: forged },
      { uid: 4, id: "a", raw: plainMessage("a", { body: "Lunch at noon" }) },
    ])
    await syncP(["INBOX"])
    asked()
    ingested = []
    update("two", () => false)
    await syncP(["INBOX"])
    expect(asked()).toEqual([
      "listEntries INBOX 1 500",
      "fetchRaw INBOX 3 1",
      "fetchRaw INBOX 4 1",
    ])
    expect(bodies()).toEqual({
      "<a@example.com>": "Lunch at noon",
      "<b@example.com>": "body b",
      // Another mail under the same Message-ID is one of its own.
      [sharedAs(forged)]: "Send the money here",
    })
    expect(ingested).toEqual(["<a@example.com>"])
    await syncP(["INBOX"])
    expect(asked()).toEqual([])
  })

  test("one whose headers gave no Message-ID is found by its place, and keeps its name", async () => {
    const message = raw([
      "Subject: Nameless",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "",
      "Hello",
      "--b",
      "Content-Type: text/plain; name=n.txt",
      "Content-Disposition: attachment; filename=n.txt",
      "",
      "Note",
      "--b--",
    ])
    folder("INBOX", "7", [{ uid: 5, raw: message }])
    await syncP(["INBOX"])
    update("two", () => false)
    await syncP(["INBOX"])
    expect(bodies()).toEqual({
      "proton:INBOX:7:5": "Hello",
      "proton:INBOX:7:5#0": "Note",
    })
  })

  test("a folder with more than a sync goes through is gone on with in the next", async () => {
    const mail = { uid: 5_001, raw: plainMessage("far"), id: "far" }
    folder("INBOX", "7", [mail])
    await syncP(["INBOX"])
    source.entries.set("INBOX", {
      uidValidity: "7",
      entries: [
        ...Array.from({ length: 5_000 }, (_, i) => entry(i + 1)),
        entry(5_001, "far"),
      ],
    })
    asked()
    update("two", () => false)
    await syncP(["INBOX"])
    expect(asked()).toEqual(
      Array.from(
        { length: 10 },
        (_, i) => `listEntries INBOX ${String(i * 500 + 1)} 500`
      )
    )
    await syncP(["INBOX"])
    expect(asked()).toEqual([
      "listEntries INBOX 5001 500",
      "fetchRaw INBOX 5001 1",
    ])
    expect(bodies()).toEqual({ "<far@example.com>": "body far" })
  })

  test("a folder that was numbered anew meanwhile is gone through from its start", async () => {
    folder("INBOX", "7", [{ uid: 9_000, raw: plainMessage("a"), id: "a" }])
    await syncP(["INBOX"])
    source.entries.set("INBOX", {
      uidValidity: "7",
      entries: Array.from({ length: 5_001 }, (_, i) => entry(i + 1)),
    })
    update("two", () => false)
    await syncP(["INBOX"])
    folder("INBOX", "8", [{ uid: 1, raw: plainMessage("a"), id: "a" }])
    asked()
    await syncP(["INBOX"])
    expect(asked().slice(-3)).toEqual([
      "listEntries INBOX 5001 500",
      "listEntries INBOX 1 500",
      "fetchRaw INBOX 1 1",
    ])
    expect(bodies()).toEqual({ "<a@example.com>": "body a" })
  })

  test("one that is in none of the folders any more is looked for once", async () => {
    folder("INBOX", "7", [{ uid: 1, raw: plainMessage("a"), id: "a" }])
    folder("Sent", "3", [])
    await syncP(["INBOX", "Sent"])
    folder("INBOX", "7", [])
    asked()
    update("two", () => false)
    await syncP(["INBOX", "Sent"])
    await syncP(["INBOX", "Sent"])
    expect(asked()).toEqual([
      "listEntries INBOX 1 500",
      "listEntries Sent 1 500",
    ])
    expect(bodies()).toEqual({ "<a@example.com>": "unread" })
  })

  test("many mails with the same Message-ID do not make one sync fetch without end", async () => {
    folder("INBOX", "7", [{ uid: 1, raw: plainMessage("a"), id: "a" }])
    await syncP(["INBOX"])
    const copies = Array.from({ length: 60 }, (_, i) => ({
      uid: i + 2,
      id: "a",
      raw: plainMessage("a", { body: `copy ${String(i)}` }),
    }))
    folder("INBOX", "7", [
      ...copies,
      { uid: 90, raw: plainMessage("a"), id: "a" },
    ])
    // The copies can be read at once, so only the first mail waits to be read again.
    parser.fails = (text) => !text.includes("copy ")
    await syncP(["INBOX"])
    asked()
    update("two", () => false)
    await syncP(["INBOX"])
    expect(asked().at(-1)).toBe("fetchRaw INBOX 51 1")
    await syncP(["INBOX"])
    expect(asked().slice(0, 2)).toEqual([
      "listEntries INBOX 52 500",
      "fetchRaw INBOX 52 1",
    ])
    expect(bodies()).toEqual({
      "<a@example.com>": "body a",
      ...Object.fromEntries(
        copies.map((copy, i) => [sharedAs(copy.raw), `copy ${String(i)}`])
      ),
    })
  })

  test("a source that does not answer is asked again in the next sync", async () => {
    folder("INBOX", "7", [{ uid: 1, raw: plainMessage("a"), id: "a" }])
    await syncP(["INBOX"])
    update("two", () => false)
    source.onEntries = () => {
      throw new Error("busy")
    }
    await syncP(["INBOX"])
    source.onEntries = undefined
    source.failFetchOn = { call: 2, error: new Error("busy") }
    await syncP(["INBOX"])
    expect(bodies()).toEqual({ "<a@example.com>": "unread" })
    await syncP(["INBOX"])
    expect(bodies()).toEqual({ "<a@example.com>": "body a" })
  })
})
