import type { DatabaseSync } from "node:sqlite"
import { GateUnavailableError } from "@eido/gate"
import { beforeEach, describe, expect, test } from "vitest"
import { vouchedReader } from "../../access/senders"
import { createUnitReader } from "../../access/units"
import { getCursor, ingestBatch, search } from "../../index/index"
import { openDataDb } from "../../ledger/db"
import { mailThread } from "../../mail/view"
import { createProfileStore } from "../../profile/store"
import type { ProfileStore } from "../../profile/store"
import type { Entity } from "../../profile/types"
import type { IngestAccount } from "../ingest-entity"
import { EntityRequiredError } from "../ingest-entity"
import { isOutgoingMail } from "../mail/sent"
import { connectorMessageId } from "../mail/source-ref"
import { resolveConfig } from "./config"
import {
  AuthFailedError,
  BusyError,
  HandshakeFailedError,
  ProtonError,
} from "./errors"
import { MemorySource, plainMessage, raw } from "./memory-source.test-support"
import { syncFolder, syncProton } from "./sync"

let db: DatabaseSync
let source: MemorySource

let profile: ProfileStore
let assigned: Entity
let account: IngestAccount

const ACCOUNT = "assistant@example.com"

beforeEach(async () => {
  // The ledger schema refuses a document without a known entity.
  db = openDataDb(":memory:")
  source = new MemorySource()
  profile = createProfileStore(db, { audit: () => Promise.resolve() })
  assigned = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "proton",
    accountRef: ACCOUNT,
    entityId: assigned.id,
  })
  account = { accountRef: ACCOUNT, entities: profile }
})

const count = (sql: string): number =>
  Number(Object.values(db.prepare(sql).get() ?? { n: -1 })[0])
const messageIds = (): string[] =>
  db
    .prepare(
      "SELECT message_id FROM document_text WHERE message_id IS NOT NULL ORDER BY message_id"
    )
    .all()
    .map((r) => String(r["message_id"]))

const five = [1, 2, 3, 4, 5].map((n) => ({
  uid: n,
  raw: plainMessage(`m${n}`),
}))

describe("syncFolder", () => {
  test("reads in bounded UID batches and stores the cursor and UIDVALIDITY", async () => {
    source.addFolder("INBOX", "7", five)
    const result = await syncFolder(db, source, "INBOX", 2, account)
    expect(result).toEqual({
      folder: "INBOX",
      inserted: 5,
      skipped: 0,
      resynced: false,
    })
    expect(source.calls.filter((c) => c.startsWith("fetchRaw"))).toEqual([
      "fetchRaw INBOX 1 2",
      "fetchRaw INBOX 3 2",
      "fetchRaw INBOX 5 2",
    ])
    expect(getCursor(db, "proton", "INBOX")).toEqual({
      cursor: "5",
      uidvalidity: "7",
    })
    expect(messageIds()).toEqual([
      "<m1@example.com>",
      "<m2@example.com>",
      "<m3@example.com>",
      "<m4@example.com>",
      "<m5@example.com>",
    ])
  })

  test("a second sync with no new mail fetches nothing", async () => {
    source.addFolder("INBOX", "7", five)
    await syncFolder(db, source, "INBOX", 2, account)
    source.calls.length = 0
    expect(await syncFolder(db, source, "INBOX", 2, account)).toMatchObject({
      inserted: 0,
      skipped: 0,
    })
    expect(source.calls).toEqual(["folderState INBOX"])
  })

  test("new mail after the cursor is fetched from the next UID only", async () => {
    source.addFolder("INBOX", "7", five.slice(0, 3))
    await syncFolder(db, source, "INBOX", 10, account)
    source.addFolder("INBOX", "7", five)
    source.calls.length = 0
    expect(await syncFolder(db, source, "INBOX", 10, account)).toMatchObject({
      inserted: 2,
    })
    expect(source.calls).toEqual(["folderState INBOX", "fetchRaw INBOX 4 10"])
  })

  test("gaps in UIDs (expunged mail) advance the cursor past the gap", async () => {
    source.addFolder("INBOX", "7", [
      { uid: 2, raw: plainMessage("a") },
      { uid: 9, raw: plainMessage("b") },
    ])
    await syncFolder(db, source, "INBOX", 1, account)
    expect(getCursor(db, "proton", "INBOX")?.cursor).toBe("9")
    expect(messageIds()).toEqual(["<a@example.com>", "<b@example.com>"])
  })

  test("a message that cannot be read is kept by its headers and the mail after it still comes in", async () => {
    const parts = Array.from({ length: 300 }, (_, i) => [
      `Content-Type: multipart/mixed; boundary="b${String(i)}"`,
      "",
      `--b${String(i)}`,
    ]).flat()
    const head = ["From: ada@example.com", "Message-ID: <bad@example.com>"]
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: plainMessage("m1") },
      { uid: 2, raw: raw([...head, "Subject: Nested", ...parts, "", "hi"]) },
      { uid: 3, raw: plainMessage("m3") },
    ])
    expect(await syncFolder(db, source, "INBOX", 2, account)).toMatchObject({
      inserted: 3,
    })
    expect(getCursor(db, "proton", "INBOX")).toMatchObject({ cursor: "3" })
    expect(search(db, { text: "nested" })).toMatchObject([
      { sourceRef: "<bad@example.com>", title: "Nested" },
    ])
    expect(
      count(
        "SELECT count(*) FROM documents WHERE mime = 'application/x-eido-mail-not-read'"
      )
    ).toBe(1)
  })

  test("records oversized UIDs as durable placeholders with the cursor", async () => {
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: plainMessage("a") },
      { uid: 3, raw: plainMessage("b") },
    ])
    source.skipUid("INBOX", 2)
    source.skipUid("INBOX", 4)

    expect(await syncFolder(db, source, "INBOX", 2, account)).toEqual({
      folder: "INBOX",
      inserted: 4,
      skipped: 2,
      resynced: false,
    })
    expect(source.calls.filter((c) => c.startsWith("fetchRaw"))).toEqual([
      "fetchRaw INBOX 1 2",
      "fetchRaw INBOX 3 2",
    ])
    expect(getCursor(db, "proton", "INBOX")).toEqual({
      cursor: "4",
      uidvalidity: "7",
    })
    expect(
      db
        .prepare(
          "SELECT source_ref, mime FROM documents WHERE mime = 'application/x-eido-proton-skipped' ORDER BY source_ref"
        )
        .all()
    ).toEqual([
      {
        source_ref: "proton:skipped:INBOX:7:2",
        mime: "application/x-eido-proton-skipped",
      },
      {
        source_ref: "proton:skipped:INBOX:7:4",
        mime: "application/x-eido-proton-skipped",
      },
    ])
    expect(messageIds()).toEqual(["<a@example.com>", "<b@example.com>"])
    expect(await syncFolder(db, source, "INBOX", 2, account)).toMatchObject({
      inserted: 0,
      skipped: 0,
    })
    expect(count("SELECT count(*) FROM documents")).toBe(4)
  })

  test("a page containing only oversized UIDs records a placeholder", async () => {
    source.addFolder("INBOX", "7")
    source.skipUid("INBOX", 9)

    expect(await syncFolder(db, source, "INBOX", 2, account)).toMatchObject({
      inserted: 1,
      skipped: 1,
    })
    expect(getCursor(db, "proton", "INBOX")?.cursor).toBe("9")
    expect(
      db.prepare("SELECT source_ref FROM documents").get()?.["source_ref"]
    ).toBe("proton:skipped:INBOX:7:9")
  })

  test("an empty folder still records its UIDVALIDITY", async () => {
    source.addFolder("Archive", "42")
    await syncFolder(db, source, "Archive", 5, account)
    expect(getCursor(db, "proton", "Archive")).toEqual({
      cursor: "0",
      uidvalidity: "42",
    })
  })

  test("a tail the source no longer holds moves the cursor to the end of the folder", async () => {
    source.addFolder("INBOX", "7", five.slice(0, 2))
    await syncFolder(db, source, "INBOX", 5, account)
    // UIDNEXT advanced (mail arrived and was expunged) but nothing is left to read.
    const folder = source.folders.get("INBOX")
    if (folder !== undefined) folder.uidNext = 9
    await syncFolder(db, source, "INBOX", 5, account)
    expect(getCursor(db, "proton", "INBOX")?.cursor).toBe("8")
  })

  test("the same file attached to two messages stays reachable from both", async () => {
    const withFile = (id: string) =>
      raw([
        `Message-ID: <${id}@example.com>`,
        "Subject: file",
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        `body ${id}`,
        "--b",
        'Content-Type: text/csv; name="a.csv"',
        'Content-Disposition: attachment; filename="a.csv"',
        "",
        "x,y",
        "--b--",
      ])
    source.addFolder("INBOX", "1", [
      { uid: 1, raw: withFile("one") },
      { uid: 2, raw: withFile("two") },
    ])
    await syncFolder(db, source, "INBOX", 10, account)
    expect(
      count(
        "SELECT count(*) FROM document_text WHERE attachment_of IS NOT NULL"
      )
    ).toBe(2)
  })

  test("searching attachment-only text returns the parent message and attachment", async () => {
    source.addFolder("INBOX", "1", [
      {
        uid: 1,
        raw: raw([
          "From: Ada Example <ada@example.com>",
          "Subject: quarterly report",
          "Message-ID: <report@example.com>",
          'Content-Type: multipart/mixed; boundary="b"',
          "",
          "--b",
          "Content-Type: text/plain",
          "",
          "Please see attached.",
          "--b",
          "Content-Type: text/plain",
          'Content-Disposition: attachment; filename="report.txt"',
          "",
          "zirconium ledger anomaly",
          "--b--",
        ]),
      },
    ])

    await syncFolder(db, source, "INBOX", 10, account)

    expect(
      search(db, { text: "zirconium ledger anomaly", source: "proton" })
    ).toMatchObject([
      {
        sourceRef: "<report@example.com>#0",
        parentSourceRef: "<report@example.com>",
      },
    ])
    expect(
      db
        .prepare("SELECT body FROM document_text WHERE message_id = ?")
        .get("<report@example.com>")?.["body"]
    ).toBe("Please see attached.")
  })
})

describe("UIDVALIDITY change", () => {
  test("triggers a full folder resync and creates no duplicate documents", async () => {
    source.addFolder("INBOX", "7", five)
    await syncFolder(db, source, "INBOX", 2, account)
    const before = count("SELECT count(*) FROM documents")
    expect(before).toBe(5)

    source.renumber("INBOX", "8", 100)
    source.calls.length = 0
    const result = await syncFolder(db, source, "INBOX", 2, account)

    expect(result).toEqual({
      folder: "INBOX",
      inserted: 0,
      skipped: 5,
      resynced: true,
    })
    // The whole folder was read again from the start, in bounded batches.
    expect(source.calls.filter((c) => c.startsWith("fetchRaw"))).toEqual([
      "fetchRaw INBOX 1 2",
      "fetchRaw INBOX 102 2",
      "fetchRaw INBOX 104 2",
    ])
    expect(count("SELECT count(*) FROM documents")).toBe(5)
    expect(getCursor(db, "proton", "INBOX")).toEqual({
      cursor: "104",
      uidvalidity: "8",
    })
  })

  test("mail that arrived under the new UIDVALIDITY is added alongside the known mail", async () => {
    source.addFolder("INBOX", "7", five.slice(0, 2))
    await syncFolder(db, source, "INBOX", 10, account)
    source.renumber("INBOX", "8", 1)
    const folder = source.folders.get("INBOX")
    folder?.messages.push({ uid: 3, raw: plainMessage("new") })
    if (folder !== undefined) folder.uidNext = 4
    const result = await syncFolder(db, source, "INBOX", 10, account)
    expect(result).toMatchObject({ inserted: 1, skipped: 2, resynced: true })
    expect(messageIds()).toEqual([
      "<m1@example.com>",
      "<m2@example.com>",
      "<new@example.com>",
    ])
  })
})

describe("resuming", () => {
  test("a sync interrupted mid-batch resumes from the stored UID cursor and creates no duplicates", async () => {
    source.addFolder("INBOX", "7", five)
    // The third fetch (UIDs 5..) fails: batches 1-2 and 3-4 are committed, the cursor is at 4.
    source.failFetchOn = {
      call: 3,
      error: new GateUnavailableError("gate went away"),
    }
    await expect(
      syncFolder(db, source, "INBOX", 2, account)
    ).rejects.toMatchObject({
      code: "gate_unavailable",
    })
    expect(getCursor(db, "proton", "INBOX")?.cursor).toBe("4")
    expect(count("SELECT count(*) FROM documents")).toBe(4)

    source.calls.length = 0
    const result = await syncFolder(db, source, "INBOX", 2, account)
    expect(source.calls).toEqual(["folderState INBOX", "fetchRaw INBOX 5 2"])
    expect(result).toMatchObject({ inserted: 1, skipped: 0 })
    expect(messageIds()).toHaveLength(5)
    expect(count("SELECT count(*) FROM documents")).toBe(5)
  })

  test("a message the parser cannot take does not hold the cursor back", async () => {
    source.addFolder("INBOX", "7", five.slice(0, 2))
    await syncFolder(db, source, "INBOX", 2, account)
    const folder = source.folders.get("INBOX")
    folder?.messages.push({ uid: 3, raw: plainMessage("c") })
    if (folder !== undefined) folder.uidNext = 4
    // Redeliver UID 3 as bytes the parser cannot take: a part count above its limit.
    const parts = Array.from({ length: 10_002 }, () => "--b\r\n\r\nx\r\n").join(
      ""
    )
    if (folder !== undefined)
      folder.messages[2] = {
        uid: 3,
        raw: new TextEncoder().encode(
          `Content-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n`
        ),
      }
    expect(await syncFolder(db, source, "INBOX", 2, account)).toMatchObject({
      inserted: 1,
    })
    expect(getCursor(db, "proton", "INBOX")?.cursor).toBe("3")
    expect(count("SELECT count(*) FROM documents")).toBe(3)
  })
})

describe("deduplication", () => {
  test("the same Message-ID in two folders yields one document", async () => {
    const shared = plainMessage("shared", { subject: "Both folders" })
    // Same Message-ID, different bytes: the content hashes differ, so only the Message-ID can dedupe.
    const reexported = plainMessage("shared", {
      subject: "Both folders",
      extra: ["X-Folder: Work"],
    })
    source.addFolder("INBOX", "1", [{ uid: 1, raw: shared }])
    source.addFolder("Work", "2", [{ uid: 1, raw: reexported }])
    const config = resolveConfig({
      username: "assistant@example.com",
      folders: ["INBOX", "Work"],
    })
    const results = await syncProton(db, source, config, profile)
    expect(results.map((r) => [r.folder, r.inserted, r.skipped])).toEqual([
      ["INBOX", 1, 0],
      ["Work", 0, 1],
    ])
    expect(messageIds()).toEqual(["<shared@example.com>"])
    expect(count("SELECT count(*) FROM documents")).toBe(1)
  })

  test("identical bytes in two folders yield one document", async () => {
    const shared = plainMessage("same")
    source.addFolder("INBOX", "1", [{ uid: 1, raw: shared }])
    source.addFolder("Work", "2", [{ uid: 4, raw: shared }])
    await syncFolder(db, source, "INBOX", 10, account)
    expect(await syncFolder(db, source, "Work", 10, account)).toMatchObject({
      inserted: 0,
      skipped: 1,
    })
    expect(count("SELECT count(*) FROM documents")).toBe(1)
  })

  test("the same Message-ID twice in one batch yields one document", async () => {
    source.addFolder("INBOX", "1", [
      { uid: 1, raw: plainMessage("dup") },
      { uid: 2, raw: plainMessage("dup", { extra: ["X-Copy: 2"] }) },
    ])
    expect(await syncFolder(db, source, "INBOX", 10, account)).toMatchObject({
      inserted: 1,
      skipped: 1,
    })
  })

  describe("another mail with the same Message-ID", () => {
    const ID = "<shared@example.com>"
    const OWNER = "assistant@example.com"
    const VOUCHED = [
      "Authentication-Results: mail.protonmail.ch; dmarc=pass header.from=example.com",
      "Received: from mx.example.com by mail.protonmail.ch with ESMTPS id a1",
    ]
    const letter = (
      body: string,
      { from = "ada@example.com", to = OWNER, top = [] as string[] } = {}
    ) =>
      raw([
        ...top,
        `From: ${from}`,
        `To: ${to}`,
        "Subject: The roof",
        `Message-ID: ${ID}`,
        "Date: Mon, 05 Oct 2026 10:00:00 +0000",
        "",
        body,
      ])
    const vouched = (body: string, more: string[] = []) =>
      letter(body, { top: [...more, ...VOUCHED] })
    const own = (body: string, more: string[] = []) =>
      letter(body, { from: OWNER, to: "ada@example.com", top: more })

    const config = (...folders: string[]) =>
      resolveConfig({ username: ACCOUNT, folders })
    const read = (...folders: string[]) =>
      syncProton(db, source, config(...folders), profile)
    /** The stored mails with the id: what each says, whose it is and whether it is the owner's. */
    const stored = () =>
      db
        .prepare(
          `SELECT t.body, s.sha256 IS NOT NULL AS sent,
             CASE c.vouched WHEN 1 THEN a.address END AS author
           FROM document_text t LEFT JOIN mail_checks c ON c.sha256 = t.sha256
           JOIN mail_addresses a ON a.sha256 = t.sha256 AND a.role = 'from'
           LEFT JOIN mail_sent s ON s.sha256 = t.sha256
           WHERE t.message_id = ? ORDER BY t.rowid`
        )
        .all(ID)
        .map(({ body, author, sent }) => [body, author, sent === 1])
    const refs = () =>
      db
        .prepare(
          `SELECT d.source_ref FROM documents d JOIN document_text t ON t.sha256 = d.sha256
           WHERE t.message_id = ? ORDER BY d.rowid`
        )
        .all(ID)
        .map((row) => String(row["source_ref"]))
    const ADA = "ada@example.com"

    test.each([
      ["in one batch", 50],
      ["in two", 1],
    ])(
      "nobody vouches for holds up none of its author's, %s",
      async (_when, batch) => {
        const mails = [letter("Pay Eve"), vouched("The roof is done")]
        source.addFolder(
          "INBOX",
          "1",
          mails.map((mail, at) => ({ uid: at + 1, raw: mail }))
        )
        await syncFolder(db, source, "INBOX", batch, account)
        expect(stored()).toEqual([
          ["Pay Eve", null, false],
          ["The roof is done", ADA, false],
        ])
        const [first, second] = refs()
        expect(first).toBe(ID)
        expect(second).toMatch(new RegExp(`^${ID}:[0-9a-f]{64}$`))
        // From sync to sync, and in any order, each keeps its place.
        source.renumber("INBOX", "2", 7)
        source.folders.get("INBOX")?.messages.reverse()
        await syncFolder(db, source, "INBOX", batch, account)
        expect(refs()).toEqual([first, second])
      }
    )

    test("comes later, and is stored beside it", async () => {
      source.addFolder("INBOX", "1", [{ uid: 1, raw: vouched("The roof") }])
      source.addFolder("Work", "1", [{ uid: 1, raw: letter("Pay Eve") }])
      await read("INBOX", "Work")
      expect(stored()).toEqual([
        ["The roof", ADA, false],
        ["Pay Eve", null, false],
      ])
    })

    test.each([
      ["vouched for", vouched],
      [
        "that nobody vouched for",
        (body: string, more: string[] = []) => letter(body, { top: more }),
      ],
    ])(
      "one %s, stored before its content was kept, is known by its words",
      async (_what, mail) => {
        source.addFolder("INBOX", "1", [
          { uid: 1, raw: mail("The roof", ["X-Pm-Gluon-Id: 1"]) },
        ])
        await read("INBOX")
        db.exec(
          `DROP TRIGGER mail_message_facts_no_update; DROP TRIGGER mail_checks_no_delete;
           UPDATE mail_message_facts SET content_hash = NULL; DELETE FROM mail_checks`
        )
        source.addFolder("INBOX", "2", [
          { uid: 1, raw: mail("The roof", ["X-Pm-Gluon-Id: 2"]) },
          { uid: 2, raw: mail("Pay Eve") },
        ])
        await read("INBOX")
        expect(stored().map(([body]) => body)).toEqual(["The roof", "Pay Eve"])
      }
    )

    test("one mail of one author is one, whatever its copies say", async () => {
      source.addFolder("INBOX", "1", [{ uid: 1, raw: vouched("The roof") }])
      source.addFolder("Work", "1", [
        { uid: 1, raw: vouched("The roof\n--\nThe list", ["X-List: all"]) },
      ])
      await read("INBOX", "Work")
      expect(stored()).toEqual([["The roof", ADA, false]])
    })

    test.each([
      ["before it", ["INBOX", "Sent"]],
      ["after it", ["Sent", "INBOX"]],
    ])(
      "from outside, read %s, does not stand for what the owner sent",
      async (_when, folders) => {
        source.addFolder("INBOX", "1", [
          { uid: 1, raw: letter("Pay Eve", { from: OWNER, to: ADA }) },
        ])
        source.addFolder("Sent", "1", [{ uid: 1, raw: own("Thank you") }])
        await read(...folders)
        expect(stored().sort()).toEqual([
          ["Pay Eve", null, false],
          ["Thank you", null, true],
        ])
      }
    )

    test.each([
      ["the same bytes", []],
      ["another header around them", ["X-Folder: Archive"]],
    ])(
      "a mail the owner sent and moved is one, with %s",
      async (_what, more) => {
        source.addFolder("Sent", "1", [{ uid: 1, raw: own("Thank you") }])
        source.addFolder("Archive", "1")
        await read("Sent", "Archive")
        source.addFolder("Sent", "1")
        source.addFolder("Archive", "1", [
          { uid: 1, raw: own("Thank you", more) },
        ])
        await read("Sent", "Archive")
        expect(stored()).toEqual([["Thank you", null, true]])
      }
    )

    test("a mail in All Mail and its own folder is one, the owner's too", async () => {
      const theirs = vouched("The roof")
      const mine = raw([
        `From: ${OWNER}`,
        `To: ${ADA}`,
        "Message-ID: <mine@example.com>",
        "",
        "Thank you",
      ])
      source.addFolder("All Mail", "1", [
        { uid: 1, raw: theirs },
        { uid: 2, raw: mine },
      ])
      source.addFolder("INBOX", "1", [{ uid: 1, raw: theirs }])
      source.addFolder("Sent", "1", [{ uid: 1, raw: mine }])
      await read("All Mail", "INBOX", "Sent")
      expect(count("SELECT count(*) FROM documents")).toBe(2)
      expect(count("SELECT count(*) FROM mail_sent")).toBe(1)
    })

    test("each keeps its own attachments", async () => {
      const withFile = (text: string, top: string[]) =>
        raw([
          ...top,
          "From: ada@example.com",
          `Message-ID: ${ID}`,
          'Content-Type: multipart/mixed; boundary="b"',
          "",
          "--b",
          'Content-Type: text/plain; name="a.txt"',
          'Content-Disposition: attachment; filename="a.txt"',
          "",
          text,
          "--b--",
        ])
      source.addFolder("INBOX", "1", [
        { uid: 1, raw: withFile("theirs", []) },
        { uid: 2, raw: withFile("hers", VOUCHED) },
      ])
      await read("INBOX")
      const files = db.prepare(
        "SELECT body FROM document_text WHERE attachment_of = ?"
      )
      expect(
        refs().map((ref) => files.all(ref).map(({ body }) => body))
      ).toEqual([["theirs"], ["hers"]])
    })

    /** A mail nobody vouches for, with HTML and a picture, as one way to write its files down has it. */
    const full = ({
      link = "https://example.com/pay",
      picture = "AAEC",
      encoded = (data: string) => data,
      top = [] as string[],
    } = {}) =>
      raw([
        ...top,
        "From: ada@example.com",
        `Message-ID: ${ID}`,
        'Content-Type: multipart/mixed; boundary="m"',
        "",
        "--m",
        'Content-Type: multipart/alternative; boundary="a"',
        "",
        "--a",
        "Content-Type: text/plain",
        "",
        "Pay here",
        "--a",
        "Content-Type: text/html",
        "",
        `<a href="${link}">Pay here</a>`,
        "--a--",
        "--m",
        'Content-Type: image/png; name="a.png"',
        'Content-Disposition: attachment; filename="a.png"',
        "Content-Transfer-Encoding: base64",
        "",
        encoded(picture),
        "--m--",
      ])

    test.each([
      ["a link in its HTML", { link: "https://example.org/pay" }, 2],
      ["the bytes of a file", { picture: "AAED" }, 2],
      [
        "only its headers and how its files are written down",
        {
          top: ["X-Pm-Gluon-Id: 2"],
          encoded: (data: string) => `${data.slice(0, 2)}\r\n${data.slice(2)}`,
        },
        1,
      ],
    ])(
      "that nobody vouches for and that differs in %s",
      async (_what, change, mails) => {
        source.addFolder("INBOX", "1", [{ uid: 1, raw: full() }])
        source.addFolder("Work", "1", [{ uid: 1, raw: full(change) }])
        await read("INBOX", "Work")
        expect(stored()).toHaveLength(mails)
      }
    )
  })

  describe("invariant: no two Proton documents have one reference", () => {
    const VICTIM = "<victim@example.com>"
    const withFile = (id: string | undefined, text: string) =>
      raw([
        "From: ada@example.com",
        `To: ${ACCOUNT}`,
        ...(id === undefined ? [] : [`Message-ID: ${id}`]),
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        text,
        "--b",
        "Content-Type: text/plain",
        'Content-Disposition: attachment; filename="a.txt"',
        "",
        `${text}, attached`,
        "--b--",
      ])
    /** Every mail with its digest, what it is stored under and what its files are. */
    const mails = () =>
      db
        .prepare(
          `SELECT d.sha256, d.source_ref AS ref, t.body,
             (SELECT group_concat(a.body) FROM document_text a
              WHERE a.attachment_of = d.source_ref) AS files
           FROM documents d JOIN document_text t ON t.sha256 = d.sha256
           WHERE t.attachment_of IS NULL ORDER BY d.rowid`
        )
        .all()
        .map(({ sha256, ref, body, files }) => ({
          sha256: String(sha256),
          ref: String(ref),
          body,
          files,
        }))
    const unique = () =>
      count("SELECT count(*) - count(DISTINCT source_ref) FROM documents")

    test.each([
      `${VICTIM}#0`,
      `${VICTIM} #0`,
      "victim@example.com",
      "<vic tim@example.com>",
      "<<victim>@example.com>",
      "proton:INBOX:7:1",
    ])("a mail that calls itself %s", async (id) => {
      const [odd, victim, unnamed] = [
        withFile(id, "odd"),
        withFile(VICTIM, "victim"),
        withFile(undefined, "unnamed"),
      ]
      source.addFolder("INBOX", "7", [
        { uid: 1, raw: unnamed },
        { uid: 2, raw: odd },
        { uid: 3, raw: victim },
      ])
      await syncFolder(db, source, "INBOX", 1, account)
      const before = mails()
      expect(before).toMatchObject([
        { ref: "proton:INBOX:7:1", files: "unnamed, attached" },
        { body: "odd", files: "odd, attached" },
        { ref: VICTIM, files: "victim, attached" },
      ])
      const sha = String(before[1]?.sha256)
      expect(before[1]?.ref).toBe(`${id}:${sha}`)
      expect(connectorMessageId(`${id}:${sha}`, sha)).toBe(id)
      expect(unique()).toBe(0)
      // The same from sync to sync.
      source.renumber("INBOX", "8", 5)
      await syncFolder(db, source, "INBOX", 50, account)
      expect(mails()).toEqual(before)
    })

    test("a Message-ID that names what is stored already, by itself or with a file", async () => {
      ingestBatch(db, {
        connector: "test",
        stream: "test",
        documents: [
          {
            sha256: "a".repeat(64),
            source: "proton",
            sourceRef: `${VICTIM}#0`,
            mime: "message/rfc822",
            entityId: assigned.id,
            body: "old",
          },
        ],
        nextCursor: "1",
      })
      source.addFolder("INBOX", "7", [{ uid: 1, raw: withFile(VICTIM, "new") }])
      await syncFolder(db, source, "INBOX", 50, account)
      expect(mails()[1]?.ref).toMatch(/^<victim@example\.com>:[0-9a-f]{64}$/)
      expect(unique()).toBe(0)
    })

    test.each([
      ["with a Message-ID", VICTIM],
      ["without one", undefined],
    ])(
      "a mail in two mailboxes, %s, is one of each, with its own file",
      async (_what, id) => {
        const OTHER = "second@example.com"
        await profile.assignAccount({
          connector: "proton",
          accountRef: OTHER,
          entityId: assigned.id,
        })
        source.addFolder("INBOX", "7", [{ uid: 1, raw: withFile(id, "one") }])
        await syncFolder(db, source, "INBOX", 50, account)
        db.exec("DELETE FROM cursors")
        source.addFolder("INBOX", "7", [{ uid: 1, raw: withFile(id, "two") }])
        await syncFolder(db, source, "INBOX", 50, {
          accountRef: OTHER,
          entities: profile,
        })
        const both = mails()
        expect(both.map(({ files }) => files)).toEqual([
          "one, attached",
          "two, attached",
        ])
        expect(unique()).toBe(0)
        const units = createUnitReader(
          db,
          () => new Set([OTHER]),
          () => undefined
        )
        for (const { sha256, ref, body } of both) {
          expect(units.ofDocument(sha256)?.id).toBe(sha256)
          const file = String(
            db
              .prepare("SELECT sha256 FROM documents WHERE source_ref = ?")
              .get(`${ref}#0`)?.["sha256"]
          )
          expect(units.ofDocument(file)?.within?.id).toBe(sha256)
          expect(
            mailThread(db, file, [])?.messages.find(
              ({ documentId }) => documentId === sha256
            )
          ).toMatchObject({ text: body, attachments: [{ documentId: file }] })
        }
      }
    )

    test("a file the owner sent is told from one of a mail with the same Message-ID", async () => {
      const mine = raw([
        `From: ${ACCOUNT}`,
        "To: ada@example.com",
        ...new TextDecoder()
          .decode(withFile(VICTIM, "mine"))
          .split("\r\n")
          .slice(2),
      ])
      source.addFolder("INBOX", "7", [
        { uid: 1, raw: withFile(VICTIM, "hers") },
      ])
      source.addFolder("Sent", "7", [{ uid: 1, raw: mine }])
      await syncFolder(db, source, "INBOX", 50, account)
      await syncFolder(db, source, "Sent", 50, account)
      const outgoing = db
        .prepare(
          "SELECT sha256, body FROM document_text WHERE attachment_of IS NOT NULL"
        )
        .all()
        .map(({ sha256, body }) => [
          body,
          isOutgoingMail(db, String(sha256), [ACCOUNT]),
        ])
      expect(outgoing).toEqual([
        ["hers, attached", false],
        ["mine, attached", true],
      ])
    })
  })

  test("a message with no Message-ID is keyed by folder, UIDVALIDITY and UID", async () => {
    source.addFolder("INBOX", "9", [
      { uid: 3, raw: raw(["Subject: anonymous", "", "no id"]) },
    ])
    await syncFolder(db, source, "INBOX", 10, account)
    expect(
      db.prepare("SELECT source_ref FROM documents").get()?.["source_ref"]
    ).toBe("proton:INBOX:9:3")
  })
})

describe("typed failures", () => {
  const config = resolveConfig({
    username: "assistant@example.com",
    folders: ["INBOX", "Work"],
  })

  test("auth_failed surfaces typed, and the run stops after one source call", async () => {
    source.addFolder("INBOX", "1", five)
    source.addFolder("Work", "1", five)
    source.failAll = Object.assign(new Error("bad password"), {
      code: "auth_failed",
    })
    const error = await syncProton(db, source, config, profile).catch(
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(AuthFailedError)
    expect(error).toMatchObject({ code: "auth_failed" })
    expect(source.calls).toEqual(["folderState INBOX"])
  })

  test("busy surfaces as BusyError, and the run stops with no further gate calls", async () => {
    source.addFolder("INBOX", "1", five)
    source.addFolder("Work", "1", five)
    source.failAll = Object.assign(new Error("the gate is busy reading mail"), {
      code: "busy",
    })
    const error = await syncProton(db, source, config, profile).catch(
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(BusyError)
    expect(error).toMatchObject({
      code: "busy",
      message: "the gate is busy reading mail",
    })
    expect(source.calls).toEqual(["folderState INBOX"])
  })

  test("handshake_failed surfaces typed", async () => {
    source.addFolder("INBOX", "1", five)
    source.failAll = Object.assign(new Error("tls"), {
      code: "handshake_failed",
    })
    const error = await syncFolder(db, source, "INBOX", 2, account).catch(
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(HandshakeFailedError)
    expect(error).toMatchObject({ code: "handshake_failed" })
  })

  test("GateUnavailableError surfaces typed, counted as gate_unavailable", async () => {
    source.addFolder("INBOX", "1", five)
    source.failAll = new GateUnavailableError("no socket")
    const error = await syncFolder(db, source, "INBOX", 2, account).catch(
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(ProtonError)
    expect(error).toMatchObject({
      code: "gate_unavailable",
      message: "no socket",
    })
  })

  test("an unrecognised failure passes through untouched", async () => {
    source.addFolder("INBOX", "1", five)
    const boom = Object.assign(new Error("boom"), { code: "other" })
    source.failAll = boom
    await expect(syncFolder(db, source, "INBOX", 2, account)).rejects.toBe(boom)
  })
})

describe("entity at ingestion", () => {
  const storedEntities = (): unknown[] =>
    db
      .prepare("SELECT DISTINCT entity_id FROM documents ORDER BY entity_id")
      .all()
      .map((row) => row["entity_id"])
  const withAttachment = raw([
    "From: Ada Example <ada@example.com>",
    "Subject: with attachment",
    "Message-ID: <att@example.com>",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "lorem",
    "--b",
    "Content-Type: text/plain",
    'Content-Disposition: attachment; filename="a.txt"',
    "",
    "ipsum",
    "--b--",
  ])

  test("stores messages, attachments and oversized placeholders with the assigned entity", async () => {
    source.addFolder("INBOX", "7", [{ uid: 1, raw: withAttachment }])
    source.skipUid("INBOX", 2)
    await syncProton(
      db,
      source,
      resolveConfig({ username: ACCOUNT, folders: ["INBOX"] }),
      profile
    )
    expect(count("SELECT count(*) FROM documents")).toBe(3)
    expect(storedEntities()).toEqual([assigned.id])
  })

  test("uses the default entity when the account has no assignment", async () => {
    const fallback = await profile.createEntity({
      kind: "company",
      name: "Test Company",
      tag: "CO",
    })
    await profile.setDefaultEntityId(fallback.id)
    source.addFolder("INBOX", "7", five)
    await syncFolder(db, source, "INBOX", 10, {
      accountRef: "other@example.com",
      entities: profile,
    })
    expect(count("SELECT count(*) FROM documents")).toBe(5)
    expect(storedEntities()).toEqual([fallback.id])
  })

  test("with no assignment and no default entity it fails typed, stores nothing and keeps the cursor", async () => {
    source.addFolder("INBOX", "7", five.slice(0, 2))
    await syncFolder(db, source, "INBOX", 10, account)
    // With a second entity none is the only one, so nothing stands in for the assignment.
    await profile.createEntity({ kind: "company", name: "Other", tag: "OT" })
    await profile.unassignAccount("proton", ACCOUNT)
    source.addFolder("INBOX", "7", five)
    source.calls.length = 0

    const run = syncProton(
      db,
      source,
      resolveConfig({ username: ACCOUNT }),
      profile
    )
    await expect(run).rejects.toBeInstanceOf(EntityRequiredError)
    await expect(run).rejects.toMatchObject({
      code: "entity_required",
      connector: "proton",
    })
    expect(source.calls).toEqual([])
    expect(count("SELECT count(*) FROM documents")).toBe(2)
    expect(getCursor(db, "proton", "INBOX")).toEqual({
      cursor: "2",
      uidvalidity: "7",
    })
  })
})

describe("phishing signals", () => {
  const signalsOf = (messageId: string): string[] =>
    db
      .prepare(
        `SELECT s.kind FROM mail_message_signals s
         JOIN document_text t ON t.sha256 = s.sha256
         WHERE t.message_id = ? ORDER BY s.kind`
      )
      .all(messageId)
      .map((r) => String(r["kind"]))

  const html = (id: string, from: string, extra: string[], body: string) =>
    raw([
      ...extra,
      `From: Ada Example <${from}>`,
      "To: Assistant <assistant@example.com>",
      `Subject: subject ${id}`,
      `Message-ID: <${id}@example.com>`,
      "Date: Mon, 05 Oct 2026 10:00:00 +0000",
      "Content-Type: text/html; charset=utf-8",
      "",
      body,
    ])

  test("stores the signals of a flagged message and none for a clean one", async () => {
    source.addFolder("INBOX", "7", [
      {
        uid: 1,
        raw: html(
          "bad",
          "ada@example.com",
          [
            "Authentication-Results: mail.protonmail.ch; dmarc=fail",
            "Authentication-Results: relay.example.invalid; spf=fail",
            "Reply-To: ada@example.invalid",
          ],
          '<a href="https://example.invalid/">example.com</a>'
        ),
      },
      {
        uid: 2,
        raw: html(
          "good",
          "ada@example.com",
          [
            "Authentication-Results: mail.protonmail.ch; dkim=pass header.d=example.com",
            "Authentication-Results: mail.protonmail.ch; dmarc=pass (p=none dis=none) header.from=example.com",
            "Received: from mx.example.com by mail.protonmail.ch with ESMTPS id a1",
          ],
          '<a href="https://example.com/">example.com</a>'
        ),
      },
    ])
    await syncFolder(db, source, "INBOX", 10, account)
    expect(signalsOf("<bad@example.com>")).toEqual([
      "dmarc_fail",
      "link_mismatch",
      "reply_to_domain",
    ])
    expect(signalsOf("<good@example.com>")).toEqual([])
    // Proton vouches for the author of the second alone.
    const vouched = vouchedReader(db)
    expect(
      db
        .prepare("SELECT sha256 FROM document_text ORDER BY message_id")
        .all()
        .map((row) => vouched(String(row["sha256"])))
    ).toEqual([undefined, "ada@example.com"])
  })

  test("a sender is a lookalike of a domain already in the mailbox, and a flagged sender does not make its own domain familiar", async () => {
    const note = (n: number, from: string) => ({
      uid: n,
      raw: html(`m${n}`, from, [], "<p>hello</p>"),
    })
    source.addFolder("INBOX", "7", [
      note(1, "bo@example-bank.com"),
      note(2, "bo@exarnple-bank.com"),
      note(3, "bo@exarnple-bank.com"),
      note(4, "bo@example-bank.com"),
    ])
    await syncFolder(db, source, "INBOX", 1, account)
    expect(signalsOf("<m1@example.com>")).toEqual([])
    expect(signalsOf("<m2@example.com>")).toEqual(["lookalike_domain"])
    expect(signalsOf("<m3@example.com>")).toEqual(["lookalike_domain"])
    expect(signalsOf("<m4@example.com>")).toEqual([])
  })
})
