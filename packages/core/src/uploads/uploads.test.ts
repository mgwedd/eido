import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest"
import { ingestBatch } from "../index/ingest"
import { search } from "../index/search"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { createParser } from "../parsers/index"
import type { Parser } from "../parsers/index"
import {
  htmlPage,
  readPgm,
  scanImage,
  scannedPdf,
  textFile,
  textPdf,
} from "../parsers/fixtures.test-support"
import type { Entity } from "../profile/types"
import {
  ingestUpload,
  listUploads,
  removeUpload,
  sanitizeFilename,
  uploadMimeForFilename,
} from "./uploads"

const CHILD = 60_000
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newParser(): Parser {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "eido-uploads-")))
  dirs.push(dataDir)
  return createParser({ dataDir })
}

const hash = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)

let db: DatabaseSync
let property: Entity
let parser: Parser
let ingested: string[][]

beforeEach(async () => {
  ;({ db, property } = await ledgerFixture())
  parser = newParser()
  ingested = []
})

function upload(bytes: Uint8Array, filename: string, mime: string) {
  return ingestUpload(
    {
      db,
      parser,
      onIngested: (documents) =>
        ingested.push(documents.map((document) => document.sha256)),
    },
    { bytes, filename, mime, entityId: property.id }
  )
}

function uploadRow(id: string): Record<string, unknown> | undefined {
  return db
    .prepare(
      "SELECT status, failure_reason, filename, entity_id, bytes FROM uploads WHERE id = ?"
    )
    .get(id)
}

function documentSource(sha256: string): unknown {
  return db
    .prepare("SELECT source FROM documents WHERE sha256 = ?")
    .get(sha256)?.["source"]
}

const hits = (text: string): string[] =>
  search(db, { text, fuzzy: false }).map((hit) => hit.sha256)

describe("sanitizeFilename", () => {
  test.each([
    ["report.pdf", "report.pdf"],
    ["../../etc/passwd.txt", "passwd.txt"],
    ["C:\\Users\\someone\\notes.md", "notes.md"],
    ["bad\u0000na\u202eme\u2028.txt", "badname.txt"],
    ["  spaced \t\n out .csv  ", "spaced out .csv"],
  ])("%j shows as %j", (raw, shown) => {
    expect(sanitizeFilename(raw)).toBe(shown)
  })

  test.each([[""], ["a/"], [".."], ["dir/."], ["\u0000\u200b"]])(
    "%j has no displayable name",
    (raw) => {
      expect(sanitizeFilename(raw)).toBeNull()
    }
  )

  test("refuses a name longer than 255 characters", () => {
    expect(sanitizeFilename(`${"a".repeat(252)}.txt`)).toBeNull()
    expect(sanitizeFilename(`${"a".repeat(251)}.txt`)).toBe(
      `${"a".repeat(251)}.txt`
    )
  })
})

describe("uploadMimeForFilename", () => {
  test.each([
    ["Scan.PDF", "application/pdf"],
    ["thread.eml", "message/rfc822"],
    ["archive.mbox", "application/mbox"],
    ["photo.jpeg", "image/jpeg"],
    ["page.tif", "image/tiff"],
    ["notes.md", "text/markdown"],
    ["page.html", "text/html"],
    [
      "Report.DOCX",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    [
      "budget.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    [
      "deck.pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
  ])("%s is %s", (name, mime) => {
    expect(uploadMimeForFilename(name)).toBe(mime)
  })

  test.each([
    ["slides.ppt"],
    ["sheet.xls"],
    ["invite.ics"],
    ["a.zip"],
    ["README"],
  ])("%s is not taken", (name) => {
    expect(uploadMimeForFilename(name)).toBeNull()
  })
})

describe("ingestUpload", () => {
  test(
    "indexes a text file under the chosen entity and runs the ingest hook",
    async () => {
      const bytes = textFile()
      const outcome = await upload(bytes, "notes.txt", "text/plain")
      expect(outcome).toMatchObject({ sha256: hash(bytes), status: "parsed" })
      expect(uploadRow(outcome.id)).toEqual({
        status: "parsed",
        failure_reason: null,
        filename: "notes.txt",
        entity_id: property.id,
        bytes: bytes.byteLength,
      })
      expect(documentSource(outcome.sha256)).toBe("upload")
      expect(hits("consectetur")).toEqual([outcome.sha256])
      expect(ingested).toEqual([[outcome.sha256]])
    },
    CHILD
  )

  test(
    "indexes the visible text of an HTML page only",
    async () => {
      const outcome = await upload(htmlPage(), "page.html", "text/html")
      expect(outcome.status).toBe("parsed")
      expect(hits("amet")).toEqual([outcome.sha256])
      expect(hits("alert")).toEqual([])
    },
    CHILD
  )

  test(
    "keeps each page of a text PDF",
    async () => {
      const pdf = textPdf([["Lorem first page"], ["Ipsum second page"]])
      const outcome = await upload(pdf, "two.pdf", "application/pdf")
      expect(outcome.status).toBe("parsed")
      const pages = db
        .prepare(
          "SELECT page FROM document_pages WHERE sha256 = ? ORDER BY page"
        )
        .all(outcome.sha256)
        .map((row) => row["page"])
      expect(pages).toEqual([1, 2])
      expect(hits("second")).toEqual([outcome.sha256])
    },
    CHILD
  )

  test(
    "records a scanned PDF as failed with ocr_unavailable and no document",
    async () => {
      const scan = scannedPdf(readPgm(scanImage()))
      const outcome = await upload(scan, "scan.pdf", "application/pdf")
      expect(outcome.status).toBe("failed")
      expect(uploadRow(outcome.id)).toMatchObject({
        status: "failed",
        failure_reason: "ocr_unavailable",
      })
      expect(documentSource(outcome.sha256)).toBeUndefined()
      expect(ingested).toEqual([])
      expect(listUploads(db)).toEqual([
        {
          sha256: outcome.sha256,
          name: "scan.pdf",
          mime: "application/pdf",
          state: "failed",
          reason: "ocr_unavailable",
          document: null,
        },
      ])
    },
    CHILD
  )

  test(
    "reports a malformed PDF as unreadable",
    async () => {
      const outcome = await upload(
        bytesOf("%PDF-1.4\nnot a real pdf body"),
        "broken.pdf",
        "application/pdf"
      )
      expect(outcome.status).toBe("failed")
      expect(documentSource(outcome.sha256)).toBeUndefined()
      expect(listUploads(db)[0]).toMatchObject({
        state: "failed",
        reason: "unreadable",
      })
    },
    CHILD
  )

  test(
    "reports a repeat of an indexed file as a duplicate that can still join a collection",
    async () => {
      const bytes = textFile()
      const first = await upload(bytes, "notes.txt", "text/plain")
      const parse = vi.spyOn(parser, "parseDocument")
      const again = await upload(bytes, "copy of notes.txt", "text/plain")
      expect(again).toMatchObject({ sha256: first.sha256, status: "duplicate" })
      expect(parse).not.toHaveBeenCalled()
      expect(uploadRow(again.id)).toMatchObject({ status: "duplicate" })
      expect(ingested).toEqual([[first.sha256]])
      db.prepare(
        "INSERT INTO collections (id, name, created_at) VALUES ('c1', 'Lorem', '2030-01-01T00:00:00.000Z')"
      ).run()
      db.prepare(
        "INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('c1', ?, '2030-01-01T00:00:00.000Z')"
      ).run(again.sha256)
      expect(
        db
          .prepare(
            "SELECT sha256 FROM collection_members WHERE collection_id = 'c1'"
          )
          .all()
          .map((row) => row["sha256"])
      ).toEqual([first.sha256])
    },
    CHILD
  )

  test(
    "reports a file another source already indexed as a duplicate, leaving its document alone",
    async () => {
      const bytes = bytesOf("Lorem ipsum from mail\n")
      const sha256 = hash(bytes)
      ingestBatch(db, {
        connector: "gmail",
        stream: "inbox",
        nextCursor: "1",
        documents: [
          {
            sha256,
            source: "gmail",
            sourceRef: "m1",
            mime: "text/plain",
            entityId: property.id,
            body: "Lorem ipsum from mail",
          },
        ],
      })
      const outcome = await upload(bytes, "mail.txt", "text/plain")
      expect(outcome.status).toBe("duplicate")
      expect(documentSource(sha256)).toBe("gmail")
      expect(
        db
          .prepare("SELECT source FROM document_heads WHERE sha256 = ?")
          .all(sha256)
      ).toEqual([])
    },
    CHILD
  )
})

describe("removeUpload", () => {
  test(
    "hides the document from search and the list, and a re-upload brings it back",
    async () => {
      const bytes = textFile()
      const first = await upload(bytes, "notes.txt", "text/plain")
      expect(await removeUpload(db, first.sha256)).toBe(true)
      expect(hits("consectetur")).toEqual([])
      expect(listUploads(db)).toEqual([])
      expect(documentSource(first.sha256)).toBe("upload")
      expect(await removeUpload(db, first.sha256)).toBe(true)

      const again = await upload(bytes, "notes.txt", "text/plain")
      expect(again.status).toBe("duplicate")
      expect(hits("consectetur")).toEqual([first.sha256])
      expect(listUploads(db).map((result) => result.state)).toEqual([
        "indexed",
        "indexed",
      ])
    },
    CHILD
  )

  test("is false for a hash no upload has", async () => {
    expect(await removeUpload(db, "c".repeat(64))).toBe(false)
  })
})

describe("listUploads", () => {
  test(
    "lists the newest upload first, with its document summary",
    async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"))
        const older = await upload(
          bytesOf("Lorem older\n"),
          "older.txt",
          "text/plain"
        )
        vi.setSystemTime(new Date("2030-01-02T00:00:00.000Z"))
        const newer = await upload(
          bytesOf("Ipsum newer\n"),
          "newer.md",
          "text/markdown"
        )
        const list = listUploads(db)
        expect(list.map((result) => result.sha256)).toEqual([
          newer.sha256,
          older.sha256,
        ])
        expect(list[0]).toMatchObject({
          name: "newer.md",
          mime: "text/markdown",
          state: "indexed",
          reason: null,
          document: {
            sha256: newer.sha256,
            name: "newer.md",
            source: "upload",
            entity: { id: property.id },
          },
        })
      } finally {
        vi.useRealTimers()
      }
    },
    CHILD
  )
})
