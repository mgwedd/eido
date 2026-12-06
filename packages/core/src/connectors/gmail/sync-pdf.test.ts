import { mkdtempSync, rmSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IntentClient } from "@eido/gate"
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest"
import { scheduleIngestedDigests } from "../../digest/ingest"
import { search } from "../../index/index"
import { openDataDb } from "../../ledger/db"
import { createParser } from "../../parsers/index"
import type { Parser } from "../../parsers/index"
import { textPdf } from "../../parsers/fixtures.test-support"
import { createProfileStore } from "../../profile/store"
import type { IngestAccount } from "../ingest-entity"
import { createGmailClient } from "./client"
import { resolveGmailConfig } from "./config"
import { createGmailFacade } from "./facade"
import { createFakeGmail, rfc822 } from "./fake-gmail.test-support"
import { syncGmail, syncGmailLabel } from "./sync"

// PDF attachments are read by the real sandboxed parser (a child process per parse).

const ACCOUNT = "owner@example.invalid"
const config = resolveGmailConfig({ batchSize: 5, fullSyncLimit: 10 })
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newParser(limits?: Parameters<typeof createParser>[0]["limits"]) {
  const dataDir = mkdtempSync(join(tmpdir(), "eido-gmail-pdf-"))
  dirs.push(dataDir)
  return createParser({ dataDir, ...(limits === undefined ? {} : { limits }) })
}

let db: DatabaseSync
let gmail: ReturnType<typeof createFakeGmail>
let account: IngestAccount

beforeEach(async () => {
  db = openDataDb(":memory:")
  gmail = createFakeGmail()
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  await profile.assignAccount({
    connector: "gmail",
    accountRef: ACCOUNT,
    entityId: entity.id,
  })
  account = { accountRef: ACCOUNT, entities: profile }
})

function addWithPdf(id: string, pdf: Uint8Array) {
  gmail.add({
    id,
    threadId: `th-${id}`,
    labelIds: ["INBOX"],
    raw: rfc822({
      messageId: `${id}@mail.example.com`,
      subject: `Mail ${id}`,
      body: "See attached.",
      attachment: {
        filename: "report.pdf",
        mime: "application/pdf",
        content: pdf,
      },
    }),
  })
}

const noIntents: IntentClient = {
  restoreTrash: () => Promise.reject(new Error("not used")),
  propose: () => Promise.reject(new Error("not used")),
  status: () => Promise.reject(new Error("not used")),
  history: () => Promise.reject(new Error("not used")),
  listPending: () => Promise.reject(new Error("not used")),
  getConnectorHealth: () => Promise.resolve([]),
}

const sync = (parser: Parser | undefined) =>
  syncGmail(
    db,
    createGmailClient(gmail.transport),
    config,
    account,
    parser === undefined ? {} : { parser }
  )

const facade = () =>
  createGmailFacade({
    db,
    intents: noIntents,
    identity: "x@example.invalid",
    profile: { getProfile: () => Promise.resolve(null) },
  })

describe("PDF attachments", () => {
  test("a synced PDF's text comes back from attachment_text, flagged untrusted", async () => {
    addWithPdf("gm-1", textPdf([["Lorem ipsum", "dolor sit"], ["amet"]]))
    await sync(newParser())
    expect(
      facade().attachment_text({ messageId: "gm-1", attachmentIndex: 0 })
    ).toEqual({
      filename: "report.pdf",
      mime: "application/pdf",
      text: "Lorem ipsum\ndolor sit\namet",
      untrusted: true,
    })
  }, 60_000)

  test("a PDF that fails to parse is indexed with no text and the sync goes on", async () => {
    const good = textPdf([["Valid text"]])
    addWithPdf("gm-1", good)
    addWithPdf("gm-2", good.subarray(0, good.length - 20))
    gmail.add({
      id: "gm-3",
      threadId: "th-3",
      labelIds: ["INBOX"],
      raw: rfc822({
        messageId: "3@m.example.com",
        subject: "Plain",
        body: "x",
      }),
    })
    const [result] = await sync(newParser())
    expect(result?.inserted).toBe(5)
    expect(
      facade().attachment_text({ messageId: "gm-2", attachmentIndex: 0 })
    ).toMatchObject({ mime: "application/pdf", text: null, untrusted: true })
    expect(
      facade().attachment_text({ messageId: "gm-1", attachmentIndex: 0 }).text
    ).toBe("Valid text")
    expect(facade().mail_get({ messageId: "gm-3" })?.text).toBe("x")
  }, 60_000)

  test("a PDF over the parser's limits is indexed with no text and the sync goes on", async () => {
    addWithPdf("gm-1", textPdf([["one"], ["two"]]))
    addWithPdf("gm-2", textPdf([["short"]]))
    const [result] = await sync(newParser({ pdfPages: 1 }))
    expect(result?.inserted).toBe(4)
    expect(
      facade().attachment_text({ messageId: "gm-1", attachmentIndex: 0 }).text
    ).toBeNull()
    expect(
      facade().attachment_text({ messageId: "gm-2", attachmentIndex: 0 }).text
    ).toBe("short")
  }, 60_000)

  test("without a parser a PDF is indexed with no text", async () => {
    addWithPdf("gm-1", textPdf([["Lorem"]]))
    await sync(undefined)
    expect(
      facade().attachment_text({ messageId: "gm-1", attachmentIndex: 0 }).text
    ).toBeNull()
  })

  test("reparsing a legacy PDF backfills page citations and schedules its digest", async () => {
    const pdf = textPdf([["page one"], ["page two"]])
    addWithPdf("gm-legacy", pdf)
    await sync(undefined)
    const storedSha: unknown = db
      .prepare("SELECT sha256 FROM documents WHERE source_ref = 'gm-legacy#0'")
      .get()?.["sha256"]
    if (typeof storedSha !== "string")
      throw new Error("legacy PDF was not stored")

    // Exercise the bounded full-sync reparse path for old messages with flattened PDFs.
    db.prepare(
      "DELETE FROM cursors WHERE connector = 'gmail' AND stream = 'INBOX'"
    ).run()
    const client = createGmailClient(gmail.transport)
    const scheduleDigest = vi.fn()
    const result = await syncGmailLabel(db, client, "INBOX", config, account, {
      parser: newParser(),
      onIngested: (documents) =>
        scheduleIngestedDigests(db, { scheduleDigest }, documents),
    })

    expect(result.inserted).toBe(0)
    expect(
      db
        .prepare(
          "SELECT page, text FROM document_pages WHERE sha256 = ? ORDER BY page"
        )
        .all(storedSha)
    ).toEqual([
      { page: 1, text: "page one" },
      { page: 2, text: "page two" },
    ])
    expect(
      db
        .prepare("SELECT body FROM document_text WHERE sha256 = ?")
        .get(storedSha)?.["body"]
    ).toBe("page one\npage two")
    expect(
      search(db, { text: "page", fuzzy: false }).map((hit) => hit.sha256)
    ).toEqual([storedSha])
    expect(
      db
        .prepare(
          "SELECT start_offset, end_offset FROM document_pages WHERE sha256 = ? ORDER BY page"
        )
        .all(storedSha)
        .map((row) => [row["start_offset"], row["end_offset"]])
    ).toEqual([
      [0, 8],
      [9, 17],
    ])
    expect(scheduleDigest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "document",
        docSha256: storedSha,
        pages: [
          { page: 1, text: "page one" },
          { page: 2, text: "page two" },
        ],
      })
    )
  }, 60_000)

  test("a PDF whose pages an earlier reparse stored, with no text, gets its text and page ranges", async () => {
    addWithPdf("gm-pages", textPdf([["zirconium ledger"], ["anomaly found"]]))
    await sync(undefined)
    const storedSha: unknown = db
      .prepare("SELECT sha256 FROM documents WHERE source_ref = 'gm-pages#0'")
      .get()?.["sha256"]
    if (typeof storedSha !== "string") throw new Error("PDF was not stored")
    // The state the page-only reparse left behind: pages with no range, body still empty.
    db.prepare(
      "INSERT INTO document_pages (sha256, page, text) VALUES (?, 1, 'zirconium ledger')"
    ).run(storedSha)
    db.prepare(
      "DELETE FROM cursors WHERE connector = 'gmail' AND stream = 'INBOX'"
    ).run()

    await sync(newParser())

    expect(
      search(db, { text: "anomaly", fuzzy: false }).map((hit) => hit.sha256)
    ).toEqual([storedSha])
    expect(
      db
        .prepare(
          "SELECT start_offset, end_offset FROM document_pages WHERE sha256 = ?"
        )
        .all(storedSha)
    ).toEqual([{ start_offset: 0, end_offset: 16 }])
  }, 60_000)
})
