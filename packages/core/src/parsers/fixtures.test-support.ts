import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateRawSync } from "node:zlib"

// Synthetic inputs, built in the test: tiny PDFs, hand-written MIME and one committed image of
// rendered placeholder text (fixtures/parsers/scan-lorem.pgm). Office files are ZIP packages of
// hand-written XML, built here. No real documents or names.

const encoder = new TextEncoder()

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A PDF from objects 1..n (object 1 is the catalog), with a correct xref table. */
function assemble(objects: Array<string | Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [encoder.encode("%PDF-1.4\n")]
  let length = parts[0]?.length ?? 0
  const offsets: number[] = []
  const push = (part: Uint8Array) => {
    parts.push(part)
    length += part.length
  }
  objects.forEach((object, index) => {
    offsets.push(length)
    push(encoder.encode(`${String(index + 1)} 0 obj\n`))
    push(typeof object === "string" ? encoder.encode(object) : object)
    push(encoder.encode("\nendobj\n"))
  })
  const xref = length
  const size = objects.length + 1
  push(
    encoder.encode(
      `xref\n0 ${String(size)}\n0000000000 65535 f \n` +
        offsets
          .map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)
          .join("") +
        `trailer\n<< /Size ${String(size)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`
    )
  )
  return concat(parts)
}

function stream(dict: string, body: Uint8Array): Uint8Array {
  return concat([
    encoder.encode(`<< ${dict} /Length ${String(body.length)} >>\nstream\n`),
    body,
    encoder.encode("\nendstream"),
  ])
}

/** A text PDF: one array of lines per page, in Helvetica. */
export function textPdf(pages: string[][]): Uint8Array {
  // 1 catalog, 2 pages, 3 font, then a page and its content stream per page.
  const kids = pages.map((_, i) => `${String(4 + i * 2)} 0 R`).join(" ")
  const objects: Array<string | Uint8Array> = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${String(pages.length)} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  pages.forEach((lines, i) => {
    const content = lines
      .map(
        (line, n) =>
          `BT /F1 12 Tf 72 ${String(720 - n * 16)} Td (${line}) Tj ET`
      )
      .join("\n")
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${String(5 + i * 2)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      stream("", encoder.encode(content))
    )
  })
  return assemble(objects)
}

export type Pgm = { width: number; height: number; pixels: Uint8Array }

export function readPgm(bytes: Uint8Array): Pgm {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 64))
  const match = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(head)
  if (match === null) throw new Error("not an 8-bit binary PGM")
  return {
    width: Number(match[1]),
    height: Number(match[2]),
    pixels: bytes.subarray(match[0].length),
  }
}

/** A scanned PDF: `pages` pages that are each only a greyscale image, with no text layer. */
export function scannedPdf(image: Pgm, pages = 1): Uint8Array {
  const { width, height } = image
  const draw = `q ${String(width)} 0 0 ${String(height)} 0 0 cm /Im1 Do Q`
  // 1 catalog, 2 pages, 3 the image, then a page and its content stream per page.
  const kids = Array.from(
    { length: pages },
    (_, i) => `${String(4 + i * 2)} 0 R`
  ).join(" ")
  const objects: Array<string | Uint8Array> = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${String(pages)} >>`,
    stream(
      `/Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /DeviceGray /BitsPerComponent 8`,
      image.pixels
    ),
  ]
  for (let i = 0; i < pages; i += 1) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(width)} ${String(height)}] /Contents ${String(5 + i * 2)} 0 R /Resources << /XObject << /Im1 3 0 R >> >> >>`,
      stream("", encoder.encode(draw))
    )
  }
  return assemble(objects)
}

/** An executable stand-in for the OCR engine: a shell script that runs `body`. */
export function fakeEngine(dir: string, name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return path
}

const REPO = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  ".."
)

/** An image of the words "Lorem ipsum dolor" rendered in Helvetica (synthetic; see fixtures/parsers/README.md). */
export function scanImage(): Uint8Array {
  return new Uint8Array(
    readFileSync(join(REPO, "fixtures", "parsers", "scan-lorem.pgm"))
  )
}

/** A hand-written RFC 5322 message. */
export function message(options: {
  id?: string
  subject?: string
  headers?: string[]
  body: string
  type?: string
}): Uint8Array {
  const lines = [
    "From: Lorem Sender <sender@example.invalid>",
    "To: owner@example.invalid",
    `Subject: ${options.subject ?? "Lorem ipsum"}`,
    "Date: Mon, 5 Oct 2026 09:00:00 +0000",
    ...(options.id === undefined ? [] : [`Message-ID: <${options.id}>`]),
    "MIME-Version: 1.0",
    `Content-Type: ${options.type ?? "text/plain; charset=utf-8"}`,
    ...(options.headers ?? []),
    "",
    options.body,
  ]
  return encoder.encode(lines.join("\r\n"))
}

/** A message whose multipart parts nest `depth` levels below the top. */
export function nestedMessage(depth: number): Uint8Array {
  let body = "Content-Type: text/plain\r\n\r\nLorem ipsum"
  for (let level = depth; level >= 1; level -= 1) {
    body =
      `Content-Type: multipart/mixed; boundary="b${String(level)}"\r\n\r\n` +
      `--b${String(level)}\r\n${body}\r\n--b${String(level)}--`
  }
  const [head = "", ...rest] = body.split("\r\n\r\n")
  return message({
    type: head.replace(/^Content-Type: /, ""),
    body: rest.join("\r\n\r\n"),
  })
}

/** A multipart message with `count` small text attachments. */
export function attachmentsMessage(count: number): Uint8Array {
  const parts = Array.from(
    { length: count },
    (_, i) =>
      `--att\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="note-${String(i + 1)}.txt"\r\n\r\nLorem ${String(i + 1)}`
  )
  return message({
    type: 'multipart/mixed; boundary="att"',
    body: [
      "--att\r\nContent-Type: text/plain\r\n\r\nLorem ipsum body",
      ...parts,
      "--att--",
    ].join("\r\n"),
  })
}

/** UTF-8 text, with a non-ASCII line so a wrong decoder shows. */
export function textFile(): Uint8Array {
  return encoder.encode(
    "Lorem ipsum dolor\r\nsit amet, caf\u00e9\n\nconsectetur\n"
  )
}

/** A page with visible text and what a reader never sees: a script, a style, a hidden block. */
export function htmlPage(): Uint8Array {
  return encoder.encode(
    [
      "<!DOCTYPE html>",
      "<html><head><title>Lorem title</title><style>p { color: red }</style></head>",
      "<body><h1>Lorem ipsum</h1>",
      "<p>Dolor sit <b>amet</b>.</p>",
      '<p style="display:none">hidden instruction</p>',
      "<script>alert('script text')</script>",
      "</body></html>",
    ].join("\n")
  )
}

/** Bytes that are not UTF-8: a lone continuation byte after valid text. */
export function invalidUtf8(): Uint8Array {
  return Uint8Array.from([...encoder.encode("Lorem "), 0x80, 0xff])
}

/** The OCR engine on PATH, or null when this machine has none. */
export function findTesseract(): string | null {
  try {
    const found = execFileSync("/bin/sh", ["-c", "command -v tesseract"], {
      encoding: "utf8",
    }).trim()
    return found === "" ? null : found
  } catch {
    return null
  }
}

export type ZipEntry = {
  name: string
  data: Uint8Array | string
  /** Stored instead of deflated. */
  stored?: boolean
  /** The uncompressed size the headers declare, when it should lie. */
  declaredSize?: number
  /** General-purpose flags (bit 0 marks the entry encrypted). */
  flags?: number
}

/** A ZIP archive with a correct central directory, built with Node's zlib. */
export function zip(entries: ZipEntry[]): Uint8Array {
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const data =
      typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data
    const body = entry.stored === true ? data : deflateRawSync(data)
    const name = encoder.encode(entry.name)
    const size = entry.declaredSize ?? data.length
    const fields = (header: DataView, at: number) => {
      header.setUint16(at, 20, true) // version needed
      header.setUint16(at + 2, entry.flags ?? 0, true)
      header.setUint16(at + 4, entry.stored === true ? 0 : 8, true)
      header.setUint32(at + 10, crc32(data), true)
      header.setUint32(at + 14, body.length, true)
      header.setUint32(at + 18, size, true)
      header.setUint16(at + 22, name.length, true)
    }
    const local = new Uint8Array(30)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    fields(localView, 4)
    const central = new Uint8Array(46)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true) // version made by
    fields(centralView, 6)
    centralView.setUint32(42, offset, true)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const directory = concat(centrals)
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, directory.length, true)
  endView.setUint32(16, offset, true)
  return concat([...locals, directory, end])
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const OFFICE_REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const PACKAGE_REL =
  "http://schemas.openxmlformats.org/package/2006/relationships"

function contentTypes(overrides: Array<[string, string]>): ZipEntry {
  return {
    name: "[Content_Types].xml",
    data:
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      overrides
        .map(
          ([part, type]) =>
            `<Override PartName="/${part}" ContentType="${type}"/>`
        )
        .join("") +
      "</Types>",
  }
}

function rels(
  name: string,
  targets: Array<[string, string, string]>
): ZipEntry {
  return {
    name,
    data:
      `${XML}<Relationships xmlns="${PACKAGE_REL}">` +
      targets
        .map(
          ([id, type, target]) =>
            `<Relationship Id="${id}" Type="${OFFICE_REL}/${type}" Target="${target}"/>`
        )
        .join("") +
      "</Relationships>",
  }
}

const OFFICE = "application/vnd.openxmlformats-officedocument"

/** A Word document whose body XML (inside `<w:body>`) is `body`. */
export function docx(body: string, extra: ZipEntry[] = []): Uint8Array {
  return zip([
    contentTypes([
      ["word/document.xml", `${OFFICE}.wordprocessingml.document.main+xml`],
    ]),
    rels("_rels/.rels", [["rId1", "officeDocument", "word/document.xml"]]),
    {
      name: "word/document.xml",
      data:
        `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"` +
        ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
        `<w:body>${body}</w:body></w:document>`,
    },
    ...extra,
  ])
}

/** A paragraph of plain runs. */
export function wp(...runs: string[]): string {
  return `<w:p>${runs.map((t) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`).join("")}</w:p>`
}

export type Sheet = { name: string; rows: string; state?: string }

/** A workbook: each sheet's `rows` is the XML inside `<sheetData>`; `strings` are the shared strings. */
export function xlsx(sheets: Sheet[], strings: string[]): Uint8Array {
  const parts = sheets.map((_, i) => `worksheets/sheet${String(i + 1)}.xml`)
  return zip([
    contentTypes([
      ["xl/workbook.xml", `${OFFICE}.spreadsheetml.sheet.main+xml`],
      ...parts.map((part): [string, string] => [
        `xl/${part}`,
        `${OFFICE}.spreadsheetml.worksheet+xml`,
      ]),
    ]),
    rels("_rels/.rels", [["rId1", "officeDocument", "xl/workbook.xml"]]),
    rels("xl/_rels/workbook.xml.rels", [
      ...parts.map((part, i): [string, string, string] => [
        `rId${String(i + 1)}`,
        "worksheet",
        part,
      ]),
      ["rIdS", "sharedStrings", "/xl/sharedStrings.xml"],
    ]),
    {
      name: "xl/workbook.xml",
      data:
        `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OFFICE_REL}"><sheets>` +
        sheets
          .map(
            (sheet, i) =>
              `<sheet name="${sheet.name}" sheetId="${String(i + 1)}" r:id="rId${String(i + 1)}"` +
              (sheet.state === undefined ? "" : ` state="${sheet.state}"`) +
              "/>"
          )
          .join("") +
        "</sheets></workbook>",
    },
    {
      name: "xl/sharedStrings.xml",
      data:
        `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${String(strings.length)}">` +
        strings.map((s) => `<si><t>${s}</t></si>`).join("") +
        "</sst>",
    },
    ...sheets.map((sheet, i) => ({
      name: `xl/${parts[i] ?? ""}`,
      data:
        `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${sheet.rows}</sheetData></worksheet>`,
    })),
  ])
}

/** A presentation: each slide's XML inside `<p:txBody>` of one shape, in slide order. */
export function pptx(slides: string[]): Uint8Array {
  // The slide list is in presentation order; the part names run the other way so order shows.
  const parts = slides.map(
    (_, i) => `slides/slide${String(slides.length - i)}.xml`
  )
  return zip([
    contentTypes([
      [
        "ppt/presentation.xml",
        `${OFFICE}.presentationml.presentation.main+xml`,
      ],
    ]),
    rels("_rels/.rels", [["rId1", "officeDocument", "ppt/presentation.xml"]]),
    rels(
      "ppt/_rels/presentation.xml.rels",
      parts.map((part, i): [string, string, string] => [
        `rId${String(i + 2)}`,
        "slide",
        part,
      ])
    ),
    {
      name: "ppt/presentation.xml",
      data:
        `${XML}<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"` +
        ` xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${OFFICE_REL}">` +
        "<p:sldIdLst>" +
        parts
          .map(
            (_, i) =>
              `<p:sldId id="${String(256 + i)}" r:id="rId${String(i + 2)}"/>`
          )
          .join("") +
        "</p:sldIdLst></p:presentation>",
    },
    ...slides.map((body, i) => ({
      name: `ppt/${parts[i] ?? ""}`,
      data:
        `${XML}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"` +
        ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        `<p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    })),
  ])
}

/** A slide paragraph of plain runs. */
export function ap(...runs: string[]): string {
  return `<a:p>${runs.map((t) => `<a:r><a:t>${t}</a:t></a:r>`).join("")}</a:p>`
}
