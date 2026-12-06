import { mkdtempSync, rmSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest"
import { scheduleIngestedDigests } from "../../digest/ingest"
import { search } from "../../index/index"
import type { IndexedDocument } from "../../index/ingest"
import { openDataDb } from "../../ledger/db"
import { textPdf } from "../../parsers/fixtures.test-support"
import { createParser } from "../../parsers/index"
import { createProfileStore } from "../../profile/store"
import type { IngestAccount } from "../ingest-entity"
import { MemorySource, raw } from "./memory-source.test-support"
import { syncFolder } from "./sync"

// PDF attachments are read by the real sandboxed parser (a child process per parse).

const ACCOUNT = "assistant@example.com"
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newParser() {
  const dataDir = mkdtempSync(join(tmpdir(), "eido-proton-pdf-"))
  dirs.push(dataDir)
  return createParser({ dataDir })
}

let db: DatabaseSync
let source: MemorySource
let account: IngestAccount

beforeEach(async () => {
  db = openDataDb(":memory:")
  source = new MemorySource()
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "proton",
    accountRef: ACCOUNT,
    entityId: entity.id,
  })
  account = { accountRef: ACCOUNT, entities: profile }
})

function withPdf(id: string, pdf: Uint8Array): Uint8Array {
  return raw([
    "From: Ada Example <ada@example.com>",
    "To: Assistant <assistant@example.com>",
    `Subject: report ${id}`,
    `Message-ID: <${id}@example.com>`,
    "Date: Mon, 05 Oct 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See attached.",
    "--b",
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(pdf).toString("base64"),
    "--b--",
  ])
}

const attachmentBody = (id: string): string | undefined => {
  const row = db
    .prepare(
      "SELECT body FROM document_text WHERE attachment_of = ? ORDER BY sha256"
    )
    .get(id)
  return row === undefined ? undefined : String(row["body"])
}

describe("Proton PDF attachments", () => {
  test("a PDF's text is searchable and its pages are stored for citation", async () => {
    source.addFolder("INBOX", "1", [
      {
        uid: 1,
        raw: withPdf("p1", textPdf([["zirconium ledger"], ["anomaly found"]])),
      },
    ])

    await syncFolder(db, source, "INBOX", 10, account, {
      parser: newParser(),
    })

    expect(attachmentBody("<p1@example.com>")).toBe(
      "zirconium ledger\nanomaly found"
    )
    expect(search(db, { text: "zirconium", source: "proton" })).toHaveLength(1)
    expect(
      db
        .prepare(
          `SELECT p.page, p.text FROM document_pages p
           JOIN document_text t ON t.sha256 = p.sha256
           WHERE t.attachment_of = ? ORDER BY p.page`
        )
        .all("<p1@example.com>")
    ).toEqual([
      { page: 1, text: "zirconium ledger" },
      { page: 2, text: "anomaly found" },
    ])
  }, 60_000)

  test("a PDF that fails to parse is indexed with no text and the sync goes on", async () => {
    const good = textPdf([["Valid text"]])
    source.addFolder("INBOX", "1", [
      { uid: 1, raw: withPdf("good", good) },
      { uid: 2, raw: withPdf("bad", good.subarray(0, good.length - 20)) },
    ])

    const result = await syncFolder(db, source, "INBOX", 10, account, {
      parser: newParser(),
    })

    expect(result.inserted).toBe(4)
    expect(attachmentBody("<bad@example.com>")).toBe("")
    expect(attachmentBody("<good@example.com>")).toBe("Valid text")
  }, 60_000)

  test("without a parser a PDF is indexed with no text", async () => {
    source.addFolder("INBOX", "1", [
      { uid: 1, raw: withPdf("p1", textPdf([["Lorem"]])) },
    ])

    await syncFolder(db, source, "INBOX", 10, account)

    expect(attachmentBody("<p1@example.com>")).toBe("")
  })

  test("onIngested receives the committed message and its attachment, and not an unchanged re-sync", async () => {
    source.addFolder("INBOX", "1", [
      { uid: 1, raw: withPdf("p1", textPdf([["Lorem"]])) },
    ])
    const onIngested = vi.fn<(documents: readonly IndexedDocument[]) => void>()

    await syncFolder(db, source, "INBOX", 10, account, {
      parser: newParser(),
      onIngested,
    })

    expect(onIngested).toHaveBeenCalledTimes(1)
    const documents = onIngested.mock.calls[0]?.[0] ?? []
    expect(documents.map((d) => d.mime).sort()).toEqual([
      "application/pdf",
      "message/rfc822",
    ])
    expect(documents.find((d) => d.mime === "application/pdf")?.body).toBe(
      "Lorem"
    )

    await syncFolder(db, source, "INBOX", 10, account, { onIngested })
    expect(onIngested).toHaveBeenCalledTimes(1)
  }, 60_000)

  describe("reparsing a legacy PDF", () => {
    const pagesOf = (id: string) =>
      db
        .prepare(
          `SELECT p.page, p.text FROM document_pages p
           JOIN document_text t ON t.sha256 = p.sha256
           WHERE t.attachment_of = ? ORDER BY p.page`
        )
        .all(id)
    const rangesOf = (id: string) =>
      db
        .prepare(
          `SELECT p.start_offset, p.end_offset FROM document_pages p
           JOIN document_text t ON t.sha256 = p.sha256
           WHERE t.attachment_of = ? ORDER BY p.page`
        )
        .all(id)
        .map((row) => [row["start_offset"], row["end_offset"]])
    const searchAttachments = (text: string) =>
      search(db, { text, fuzzy: false }).map((hit) =>
        String(
          db
            .prepare("SELECT attachment_of FROM document_text WHERE sha256 = ?")
            .get(hit.sha256)?.["attachment_of"]
        )
      )
    const documentCount = () =>
      Number(db.prepare("SELECT count(*) AS n FROM documents").get()?.["n"])
    // A full sync reads the folder from its first UID, as after a lost cursor.
    const forgetCursor = () =>
      db
        .prepare(
          "DELETE FROM cursors WHERE connector = 'proton' AND stream = 'INBOX'"
        )
        .run()

    test("a message indexed without a parser gains its pages and digest once a parser is present, with no duplicate documents", async () => {
      source.addFolder("INBOX", "1", [
        {
          uid: 1,
          raw: withPdf(
            "p1",
            textPdf([["zirconium ledger"], ["anomaly found"]])
          ),
        },
      ])
      await syncFolder(db, source, "INBOX", 10, account)
      const stored = documentCount()
      expect(pagesOf("<p1@example.com>")).toEqual([])
      forgetCursor()
      const scheduleDigest = vi.fn()

      const result = await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
        onIngested: (documents) =>
          scheduleIngestedDigests(db, { scheduleDigest }, documents),
      })

      expect(result.inserted).toBe(0)
      expect(documentCount()).toBe(stored)
      expect(pagesOf("<p1@example.com>")).toEqual([
        { page: 1, text: "zirconium ledger" },
        { page: 2, text: "anomaly found" },
      ])
      expect(attachmentBody("<p1@example.com>")).toBe(
        "zirconium ledger\nanomaly found"
      )
      expect(searchAttachments("zirconium")).toEqual(["<p1@example.com>"])
      expect(rangesOf("<p1@example.com>")).toEqual([
        [0, 16],
        [17, 30],
      ])
      expect(scheduleDigest).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "document",
          pages: [
            { page: 1, text: "zirconium ledger" },
            { page: 2, text: "anomaly found" },
          ],
        })
      )
    }, 60_000)

    test("a PDF whose pages an earlier reparse stored, with no text, gets its text and page ranges", async () => {
      source.addFolder("INBOX", "1", [
        {
          uid: 1,
          raw: withPdf(
            "p1",
            textPdf([["zirconium ledger"], ["anomaly found"]])
          ),
        },
      ])
      await syncFolder(db, source, "INBOX", 10, account)
      // The state the page-only reparse left behind: pages with no range, body still empty.
      db.exec(
        `INSERT INTO document_pages (sha256, page, text)
         SELECT sha256, 1, 'zirconium ledger' FROM document_text WHERE attachment_of IS NOT NULL`
      )
      expect(attachmentBody("<p1@example.com>")).toBe("")
      forgetCursor()

      await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
      })

      expect(attachmentBody("<p1@example.com>")).toBe(
        "zirconium ledger\nanomaly found"
      )
      expect(searchAttachments("anomaly")).toEqual(["<p1@example.com>"])
      expect(rangesOf("<p1@example.com>")).toEqual([[0, 16]])
    }, 60_000)

    test("an incremental sync does not read an indexed message again", async () => {
      source.addFolder("INBOX", "1", [
        { uid: 1, raw: withPdf("p1", textPdf([["Lorem"]])) },
      ])
      await syncFolder(db, source, "INBOX", 10, account)

      await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
      })

      expect(pagesOf("<p1@example.com>")).toEqual([])
    }, 60_000)

    test("a run reparses at most the limit, and the next full sync takes the rest", async () => {
      source.addFolder("INBOX", "1", [
        { uid: 1, raw: withPdf("p1", textPdf([["one"]])) },
        { uid: 2, raw: withPdf("p2", textPdf([["two"]])) },
        { uid: 3, raw: withPdf("p3", textPdf([["three"]])) },
      ])
      await syncFolder(db, source, "INBOX", 10, account)
      const reparse = async () => {
        forgetCursor()
        await syncFolder(db, source, "INBOX", 10, account, {
          parser: newParser(),
          reparseLimit: 2,
        })
      }
      const withPages = () =>
        ["p1", "p2", "p3"].filter(
          (id) => pagesOf(`<${id}@example.com>`).length > 0
        )

      await reparse()
      expect(withPages()).toEqual(["p1", "p2"])

      await reparse()
      expect(withPages()).toEqual(["p1", "p2", "p3"])
    }, 90_000)

    test("a message whose pages are stored is not submitted again", async () => {
      source.addFolder("INBOX", "1", [
        { uid: 1, raw: withPdf("p1", textPdf([["Lorem"]])) },
      ])
      const onIngested =
        vi.fn<(documents: readonly IndexedDocument[]) => void>()
      await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
      })

      forgetCursor()
      await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
        onIngested,
      })

      expect(onIngested).not.toHaveBeenCalled()
    }, 60_000)

    test("a PDF that still fails to parse stays as indexed and raises no digest", async () => {
      const good = textPdf([["Valid text"]])
      source.addFolder("INBOX", "1", [
        { uid: 1, raw: withPdf("bad", good.subarray(0, good.length - 20)) },
      ])
      await syncFolder(db, source, "INBOX", 10, account)
      forgetCursor()
      const onIngested =
        vi.fn<(documents: readonly IndexedDocument[]) => void>()

      await syncFolder(db, source, "INBOX", 10, account, {
        parser: newParser(),
        onIngested,
      })

      expect(pagesOf("<bad@example.com>")).toEqual([])
      expect(onIngested).not.toHaveBeenCalled()
    }, 60_000)
  })
})
