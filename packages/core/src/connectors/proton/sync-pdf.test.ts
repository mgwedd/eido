import { mkdtempSync, rmSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest"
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
})
