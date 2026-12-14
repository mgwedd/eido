import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { readJob, writeResult } from "./child-io"
import {
  ap,
  docx,
  fakeEngine,
  htmlPage,
  invalidUtf8,
  message,
  pptx,
  scanImage,
  textFile,
  wp,
  xlsx,
  zip,
  textPdf,
} from "./fixtures.test-support"
import { storeOriginal } from "./store"
import { DEFAULT_LIMITS, resolveLimits } from "./types"
import type { ParseLimits } from "./types"
import { parsePayload, runParse } from "./worker"
import type { WorkerPayload } from "./worker"

// The child's logic, run in-process so it is covered; parse-document.test.ts runs it in a child.

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-worker-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function payload(
  bytes: Uint8Array,
  mime: string,
  extra: Partial<WorkerPayload> = {}
): WorkerPayload {
  const { sha256, blobPath } = storeOriginal(dir, bytes)
  return {
    blobPath,
    sha256,
    mime,
    limits: { ...DEFAULT_LIMITS },
    ocrBinary: null,
    ...extra,
  }
}

describe("parsePayload", () => {
  const good = {
    blobPath: "/b",
    sha256: "s",
    mime: "application/pdf",
    limits: DEFAULT_LIMITS,
    ocrBinary: null,
  }

  it("accepts a payload the parent wrote", () => {
    expect(parsePayload(JSON.parse(JSON.stringify(good)))).toEqual(good)
    expect(
      parsePayload({ ...good, ocrBinary: "/usr/bin/tesseract" }).ocrBinary
    ).toBe("/usr/bin/tesseract")
  })

  it.each([
    ["null", null],
    ["a string", "payload"],
    ["no mime", { ...good, mime: undefined }],
    ["a numeric path", { ...good, blobPath: 1 }],
    ["a numeric hash", { ...good, sha256: 1 }],
    ["a numeric engine", { ...good, ocrBinary: 1 }],
    ["no limits", { ...good, limits: null }],
    [
      "a string limit",
      { ...good, limits: { ...DEFAULT_LIMITS, heapMiB: "512" } },
    ],
    [
      "a missing limit",
      { ...good, limits: { ...DEFAULT_LIMITS, mimeDepth: undefined } },
    ],
  ])("refuses %s", (_, value) => {
    expect(() => parsePayload(value)).toThrow()
  })

  it("refuses a limit that is not a positive integer", () => {
    expect(() =>
      parsePayload({ ...good, limits: { ...DEFAULT_LIMITS, timeoutMs: -1 } })
    ).toThrow(RangeError)
  })
})

describe("runParse", () => {
  it("parses a PDF into text and offsets", async () => {
    const p = payload(textPdf([["Lorem"], ["ipsum"]]), "application/pdf")
    expect(await runParse(p, dir)).toEqual({
      ok: true,
      sha256: p.sha256,
      trust: "untrusted",
      text: "Lorem\nipsum",
      offsets: [
        { offset: 0, page: 1, line: 1 },
        { offset: 6, page: 2, line: 1 },
      ],
      pages: 2,
    })
  })

  it("parses a message with null pages", async () => {
    const result = await runParse(
      payload(message({ body: "Lorem body" }), "message/rfc822; charset=x"),
      dir
    )
    expect(result.ok && result.pages).toBeNull()
    expect(result.ok && result.text).toContain("\nLorem body")
  })

  it.each([
    ["markdown", "text/markdown"],
    ["csv", "text/csv; charset=utf-8"],
    ["json", "application/json"],
    ["yaml", "application/yaml"],
    ["a log", "text/plain"],
  ])("parses UTF-8 text declared as %s", async (_, mime) => {
    const p = payload(textFile(), mime)
    expect(await runParse(p, dir)).toEqual({
      ok: true,
      sha256: p.sha256,
      trust: "untrusted",
      text: "Lorem ipsum dolor\nsit amet, caf\u00e9\n\nconsectetur\n",
      offsets: [
        { offset: 0, line: 1 },
        { offset: 18, line: 2 },
        { offset: 33, line: 3 },
        { offset: 34, line: 4 },
        { offset: 46, line: 5 },
      ],
      pages: null,
    })
  })

  it("strips characters a reader cannot see from plain text, keeping the rest verbatim", async () => {
    const hidden = new TextEncoder().encode("Lorem\u200b ipsum\u{e0041}")
    const result = await runParse(payload(hidden, "text/plain"), dir)
    expect(result.ok && result.text).toBe("Lorem ipsum")
  })

  it("parses HTML to the text a reader sees, without scripts, styles or hidden blocks", async () => {
    const result = await runParse(payload(htmlPage(), "text/html"), dir)
    expect(result.ok && result.text).toBe("Lorem ipsum\n\nDolor sit amet.")
  })

  it("reads an HTML fragment declared as HTML", async () => {
    const fragment = new TextEncoder().encode("<p>Lorem <i>ipsum</i></p>")
    const result = await runParse(payload(fragment, "text/html"), dir)
    expect(result.ok && result.text).toBe("Lorem ipsum")
  })

  it.each([
    ["HTML under a CSV label", htmlPage(), "text/csv"],
    ["a PDF under a text label", textPdf([["x"]]), "text/plain"],
    ["a file with NUL bytes", Uint8Array.from([0x61, 0, 0x62]), "text/plain"],
    ["a text file under a PDF label", textFile(), "application/pdf"],
  ])("refuses %s as unsupported", async (_, bytes, mime) => {
    const result = await runParse(payload(bytes, mime), dir)
    expect(result).toMatchObject({ ok: false, reason: "unsupported" })
  })

  it("refuses invalid UTF-8 as malformed", async () => {
    const p = payload(invalidUtf8(), "text/plain")
    expect(await runParse(p, dir)).toEqual({
      ok: false,
      sha256: p.sha256,
      reason: "malformed",
      detail: "the file is not valid UTF-8 text",
    })
  })

  it.each([
    [
      "an unparsed type",
      "application/octet-stream",
      "application/octet-stream is not parsed",
    ],
    [
      "a mismatched type",
      "image/png",
      "declared image/png but the bytes are application/pdf",
    ],
  ])("is unsupported for %s", async (_, mime, detail) => {
    const p = payload(textPdf([["x"]]), mime)
    expect(await runParse(p, dir)).toEqual({
      ok: false,
      sha256: p.sha256,
      reason: "unsupported",
      detail,
    })
  })

  it("parses a Word document to one line per paragraph, with null pages", async () => {
    const p = payload(
      docx(wp("Lorem ", "ipsum") + wp("dolor")),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    expect(await runParse(p, dir)).toEqual({
      ok: true,
      sha256: p.sha256,
      trust: "untrusted",
      text: "Lorem ipsum\ndolor",
      offsets: [
        { offset: 0, line: 1 },
        { offset: 12, line: 2 },
      ],
      pages: null,
    })
  })

  it("parses a workbook to a page per sheet and a slide deck to a page per slide", async () => {
    const book = await runParse(
      payload(
        xlsx(
          [
            {
              name: "Lorem",
              rows: '<row><c t="s"><v>0</v></c><c><v>7</v></c></row>',
            },
          ],
          ["ipsum"]
        ),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      ),
      dir
    )
    expect(book.ok && [book.text, book.pages]).toEqual(["Lorem\nipsum\t7", 1])
    const deck = await runParse(
      payload(
        pptx([ap("dolor"), ap("sit")]),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      ),
      dir
    )
    expect(deck.ok && [deck.text, deck.offsets, deck.pages]).toEqual([
      "dolor\nsit",
      [
        { offset: 0, page: 1, line: 1 },
        { offset: 6, page: 2, line: 1 },
      ],
      2,
    ])
  })

  it("refuses a zip bomb as oversize and a nested archive as unsupported", async () => {
    const DOCX =
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    const bomb = docx(wp("x"), [
      { name: "word/media/fill.bin", data: new Uint8Array(4 * 1024 * 1024) },
    ])
    const bombed = payload(bomb, DOCX)
    expect(await runParse(bombed, dir)).toEqual({
      ok: false,
      sha256: bombed.sha256,
      reason: "oversize",
      detail:
        "entry word/media/fill.bin expands more than 200 times (a zip bomb)",
    })
    const nested = payload(
      zip([
        { name: "[Content_Types].xml", data: zip([{ name: "a", data: "b" }]) },
      ]),
      DOCX
    )
    expect(await runParse(nested, dir)).toEqual({
      ok: false,
      sha256: nested.sha256,
      reason: "unsupported",
      detail:
        "entry [Content_Types].xml is a nested archive, which is not opened",
    })
  })

  it("is oversize when the text passes the output limit", async () => {
    const limits: ParseLimits = resolveLimits({ outputChars: 3 })
    const result = await runParse(
      payload(textPdf([["Lorem"]]), "application/pdf", { limits }),
      dir
    )
    expect(result).toMatchObject({
      ok: false,
      reason: "oversize",
      detail: "5 characters of text, more than 3",
    })
  })

  it("reads an image with the OCR engine, one page per form feed", async () => {
    const engine = fakeEngine(
      dir,
      "two.sh",
      "printf 'Lorem\\nipsum\\fdolor\\f'"
    )
    const result = await runParse(
      payload(scanImage(), "image/x-portable-graymap", { ocrBinary: engine }),
      dir
    )
    if (!result.ok) throw new Error(result.detail)
    expect(result.text).toBe("Lorem\nipsum\ndolor")
    expect(result.pages).toBe(2)
    expect(result.offsets).toEqual([
      { offset: 0, page: 1, line: 1 },
      { offset: 6, page: 1, line: 2 },
      { offset: 12, page: 2, line: 1 },
    ])
  })

  it("keeps a blank image page as a page with no lines", async () => {
    const engine = fakeEngine(dir, "blank.sh", "printf '\\f'")
    const result = await runParse(
      payload(scanImage(), "image/x-portable-graymap", { ocrBinary: engine }),
      dir
    )
    expect(result).toMatchObject({ ok: true, text: "", offsets: [], pages: 1 })
  })

  it("is oversize when an image has more pages than the OCR limit", async () => {
    const engine = fakeEngine(dir, "many.sh", "printf 'a\\fb\\fc'")
    const limits = resolveLimits({ ocrPages: 2 })
    const result = await runParse(
      payload(scanImage(), "image/x-portable-graymap", {
        ocrBinary: engine,
        limits,
      }),
      dir
    )
    expect(result).toMatchObject({
      ok: false,
      reason: "oversize",
      detail: "3 image pages, more than 2",
    })
  })

  it("is ocr_unavailable for an image with no engine", async () => {
    const result = await runParse(
      payload(scanImage(), "image/x-portable-graymap"),
      dir
    )
    expect(result).toMatchObject({ ok: false, reason: "ocr_unavailable" })
  })

  it("reports an unexpected error as crashed instead of throwing", async () => {
    const p = {
      ...payload(textPdf([["x"]]), "application/pdf"),
      blobPath: join(dir, "gone"),
    }
    expect(await runParse(p, dir)).toEqual({
      ok: false,
      sha256: p.sha256,
      reason: "crashed",
      detail: "the parser failed (Error)",
    })
  })
})

describe("child-io", () => {
  it("reads the job named by the first argument and writes the result once", () => {
    const jobPath = join(dir, "job.json")
    const resultPath = join(dir, "result.json")
    writeFileSync(
      jobPath,
      JSON.stringify({ resultPath, workDir: dir, payload: { a: 1 } })
    )
    const job = readJob(["node", "worker.ts", jobPath])
    expect(job).toEqual({ resultPath, workDir: dir, payload: { a: 1 } })
    writeResult(job, { ok: true })
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual({ ok: true })
    expect(() => writeResult(job, { ok: false })).toThrow(/EEXIST/)
  })

  it("leaves the payload undefined when the job has none", () => {
    const jobPath = join(dir, "bare.json")
    writeFileSync(jobPath, JSON.stringify({ resultPath: "/r", workDir: "/w" }))
    expect(readJob(["node", "x", jobPath]).payload).toBeUndefined()
  })

  it("refuses a missing argument or a file that is not a job", () => {
    expect(() => readJob(["node", "x"])).toThrow(
      "the parse child needs a job file"
    )
    const jobPath = join(dir, "bad.json")
    writeFileSync(jobPath, JSON.stringify({ resultPath: 1, workDir: "/w" }))
    expect(() => readJob(["node", "x", jobPath])).toThrow(
      "the job file is not a parse job"
    )
    writeFileSync(jobPath, "null")
    expect(() => readJob(["node", "x", jobPath])).toThrow(
      "the job file is not a parse job"
    )
  })
})
