// Declared types are untrusted: a sender labels the attachment. The parser picks the format from
// the declared type and then checks that the bytes agree before handing them to a library.

export type Format =
  "mime" | "mbox" | "pdf" | "image" | "text" | "docx" | "xlsx" | "pptx"

const FORMATS: Readonly<Record<string, Format>> = {
  "message/rfc822": "mime",
  "application/mbox": "mbox",
  "application/pdf": "pdf",
  "image/png": "image",
  "image/jpeg": "image",
  "image/tiff": "image",
  "image/x-portable-graymap": "image",
  "text/plain": "text",
  "text/markdown": "text",
  "text/csv": "text",
  "application/json": "text",
  "application/yaml": "text",
  "text/yaml": "text",
  "text/html": "text",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
}

/** The declared type for an extension of a text format an upload may carry; null for any other. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  html: "text/html",
  htm: "text/html",
}

/** The text type a file name's extension declares, or null when it names no supported text format. */
export function textMimeForFilename(name: string): string | null {
  const dot = name.lastIndexOf(".")
  if (dot === -1) return null
  return EXTENSIONS[name.slice(dot + 1).toLowerCase()] ?? null
}

/** `Type/Sub; param=x` becomes `type/sub`. */
export function normalizeMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase()
}

/** The format a declared type is parsed as, or null when it is not supported. */
export function formatOf(mime: string): Format | null {
  return FORMATS[normalizeMime(mime)] ?? null
}

const MAGIC: ReadonlyArray<{ type: string; bytes: readonly number[] }> = [
  { type: "application/pdf", bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
  {
    type: "image/png",
    bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  },
  { type: "image/jpeg", bytes: [0xff, 0xd8, 0xff] },
  { type: "image/tiff", bytes: [0x49, 0x49, 0x2a, 0x00] }, // little-endian
  { type: "image/tiff", bytes: [0x4d, 0x4d, 0x00, 0x2a] }, // big-endian
  { type: "image/x-portable-graymap", bytes: [0x50, 0x35] }, // P5
  { type: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38] },
  { type: "application/zip", bytes: [0x50, 0x4b, 0x03, 0x04] },
]

const HTML_START = /^\s*<(?:!doctype\s+html|html[\s>])/i

/**
 * The type the bytes start with: a binary format by its magic number, or `text/html` when they
 * open with an HTML doctype or root tag. Null for other text or an unknown format.
 */
export function sniff(bytes: Uint8Array): string | null {
  const hit = MAGIC.find(({ bytes: magic }) =>
    magic.every((byte, index) => bytes[index] === byte)
  )
  if (hit !== undefined) return hit.type
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const head = new TextDecoder("latin1").decode(
    bytes.subarray(bom ? 3 : 0, 512)
  )
  return HTML_START.test(head) ? "text/html" : null
}

/** Why the bytes do not match the declared type, or null when they do. */
export function mismatch(mime: string, bytes: Uint8Array): string | null {
  const declared = normalizeMime(mime)
  const actual = sniff(bytes)
  const format = formatOf(declared)
  if (format === "mime" || format === "mbox") {
    return actual === null
      ? null
      : `declared ${declared} but the bytes are ${actual}`
  }
  if (format === "text") {
    if (actual === null || actual === declared) return null
    // HTML bytes under another text label are mislabelled; a binary format is not text at all.
    return `declared ${declared} but the bytes are ${actual}`
  }
  if (format === "docx" || format === "xlsx" || format === "pptx") {
    // An Office Open XML file is a ZIP package; office.ts checks which kind it is.
    if (actual === "application/zip") return null
    return `declared ${declared} but the bytes are ${actual ?? "not a ZIP package"}`
  }
  if (actual === declared) return null
  return `declared ${declared} but the bytes are ${actual ?? "not that format"}`
}
