import { describe, expect, it } from "vitest"
import {
  formatOf,
  mismatch,
  normalizeMime,
  sniff,
  textMimeForFilename,
} from "./sniff"

const bytes = (...values: number[]) => Uint8Array.from(values)
const PDF = new TextEncoder().encode("%PDF-1.7\n")
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)

describe("normalizeMime and formatOf", () => {
  it("drops parameters and case", () => {
    expect(normalizeMime(" Application/PDF; name=x.pdf")).toBe(
      "application/pdf"
    )
  })

  it.each([
    ["message/rfc822", "mime"],
    ["application/mbox", "mbox"],
    ["application/pdf", "pdf"],
    ["image/png", "image"],
    ["IMAGE/JPEG", "image"],
    ["image/tiff", "image"],
    ["image/x-portable-graymap", "image"],
    ["text/plain", "text"],
    ["text/markdown", "text"],
    ["text/csv", "text"],
    ["application/json", "text"],
    ["application/yaml", "text"],
    ["text/yaml", "text"],
    ["text/html; charset=utf-8", "text"],
    [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "docx",
    ],
    [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "xlsx",
    ],
    [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "pptx",
    ],
    ["application/msword", null],
    ["application/octet-stream", null],
    ["", null],
  ])("%s is parsed as %s", (mime, format) => {
    expect(formatOf(mime)).toBe(format)
  })
})

describe("sniff", () => {
  it.each([
    [PDF, "application/pdf"],
    [PNG, "image/png"],
    [bytes(0xff, 0xd8, 0xff, 0xe0), "image/jpeg"],
    [bytes(0x49, 0x49, 0x2a, 0x00), "image/tiff"],
    [bytes(0x4d, 0x4d, 0x00, 0x2a), "image/tiff"],
    [new TextEncoder().encode("P5\n1 1\n255\n"), "image/x-portable-graymap"],
    [new TextEncoder().encode("GIF89a"), "image/gif"],
    [bytes(0x50, 0x4b, 0x03, 0x04), "application/zip"],
    [new TextEncoder().encode("From: a@example.invalid"), null],
    [new TextEncoder().encode("<!DOCTYPE HTML>\n<p>x</p>"), "text/html"],
    [new TextEncoder().encode("\ufeff  <html lang=en>"), "text/html"],
    [new TextEncoder().encode("<htmlish>"), null],
    [new TextEncoder().encode("<p>fragment</p>"), null],
    [bytes(), null],
  ])("recognises %o as %s", (input, type) => {
    expect(sniff(input)).toBe(type)
  })
})

describe("mismatch", () => {
  it("accepts bytes that match the declared type", () => {
    expect(mismatch("application/pdf", PDF)).toBeNull()
    expect(mismatch("image/png", PNG)).toBeNull()
    expect(
      mismatch("message/rfc822", new TextEncoder().encode("Subject: x"))
    ).toBeNull()
  })

  it("rejects a binary format declared as mail", () => {
    expect(mismatch("message/rfc822", PDF)).toBe(
      "declared message/rfc822 but the bytes are application/pdf"
    )
    expect(mismatch("application/mbox", PNG)).toBe(
      "declared application/mbox but the bytes are image/png"
    )
  })

  it("rejects bytes of another type, or of no known type", () => {
    expect(mismatch("image/jpeg", PNG)).toBe(
      "declared image/jpeg but the bytes are image/png"
    )
    expect(mismatch("application/pdf", new TextEncoder().encode("hello"))).toBe(
      "declared application/pdf but the bytes are not that format"
    )
  })
})

describe("mismatch for Office types", () => {
  const DOCX =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

  it("accepts a ZIP package under an Office label", () => {
    expect(mismatch(DOCX, bytes(0x50, 0x4b, 0x03, 0x04, 0x14))).toBeNull()
  })

  it("rejects other bytes under an Office label", () => {
    expect(mismatch(DOCX, PDF)).toBe(
      `declared ${DOCX} but the bytes are application/pdf`
    )
    expect(mismatch(DOCX, new TextEncoder().encode("Lorem"))).toBe(
      `declared ${DOCX} but the bytes are not a ZIP package`
    )
  })
})

describe("mismatch for text types", () => {
  const encode = (text: string) => new TextEncoder().encode(text)

  it("accepts plain text and HTML under their own labels", () => {
    expect(mismatch("text/plain", encode("Lorem ipsum"))).toBeNull()
    expect(mismatch("text/html", encode("<p>fragment</p>"))).toBeNull()
    expect(mismatch("text/html", encode("<!doctype html><p>x"))).toBeNull()
  })

  it("rejects HTML bytes under another text label", () => {
    expect(mismatch("text/csv", encode("<html><body>x"))).toBe(
      "declared text/csv but the bytes are text/html"
    )
  })

  it("rejects a binary format labelled as text", () => {
    expect(mismatch("text/plain", PDF)).toBe(
      "declared text/plain but the bytes are application/pdf"
    )
    expect(mismatch("application/json", PNG)).toBe(
      "declared application/json but the bytes are image/png"
    )
  })

  it("rejects text labelled as a PDF", () => {
    expect(mismatch("application/pdf", encode("<html>"))).toBe(
      "declared application/pdf but the bytes are text/html"
    )
  })
})

describe("textMimeForFilename", () => {
  it.each([
    ["notes.txt", "text/plain"],
    ["server.LOG", "text/plain"],
    ["readme.md", "text/markdown"],
    ["table.csv", "text/csv"],
    ["data.json", "application/json"],
    ["conf.yml", "application/yaml"],
    ["conf.yaml", "application/yaml"],
    ["page.html", "text/html"],
    ["page.htm", "text/html"],
    ["archive.tar.gz", null],
    ["scan.pdf", null],
    ["no-extension", null],
  ])("%s declares %s", (name, mime) => {
    expect(textMimeForFilename(name)).toBe(mime)
  })
})
