import { posix } from "node:path"
import { Parser } from "htmlparser2"
import { stripInvisible } from "../connectors/mail/html-text"
import { splitLines } from "./offsets"
import type { Section } from "./offsets"
import { ParseFailed } from "./types"
import type { ParseLimits } from "./types"
import { openZip } from "./zip"
import type { ZipArchive, ZipLimits } from "./zip"

// Word, Excel and PowerPoint files (Office Open XML): a ZIP package of XML parts. zip.ts opens
// the package under zip-bomb limits; the XML goes through htmlparser2 in XML mode, which never
// expands a DTD entity or fetches anything. Only the parts that hold the text a reader sees are
// read: the document body, the visible sheets with their shared strings, and the slides in order.
// Hidden text, hidden sheets and characters a person cannot see are dropped, as for HTML.

export type OfficeFormat = "docx" | "xlsx" | "pptx"

const MAIN_PART: Readonly<Record<OfficeFormat, string>> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
}

const REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"

/** The highest column a sheet has (XFD). */
const MAX_COLUMN = 16_384

type Element = { name: string; attrs: Readonly<Record<string, string>> }

type XmlHandlers = {
  open?: (element: Element, stack: readonly string[]) => void
  close?: (name: string, stack: readonly string[]) => void
  text?: (text: string, stack: readonly string[]) => void
}

const UTF8 = new TextDecoder("utf-8", { fatal: true })

/** `w:t` is `t`: prefixes are only conventions, so elements are matched by local name. */
function localName(name: string): string {
  return name.slice(name.indexOf(":") + 1)
}

/** The value of the attribute with local name `name`, whatever its prefix. */
function attr(element: Element, name: string): string | undefined {
  const key = Object.keys(element.attrs).find((k) => localName(k) === name)
  return key === undefined ? undefined : element.attrs[key]
}

/**
 * The relationship id of an element: the prefixed `id` attribute (`r:id`). An unprefixed `id`
 * is the element's own number (`p:sldId id="256"`), so the two are told apart by the prefix.
 */
function relId(element: Element): string | undefined {
  const key = Object.keys(element.attrs).find(
    (k) => k.includes(":") && localName(k) === "id"
  )
  return key === undefined ? undefined : element.attrs[key]
}

/** Walks one XML part, calling the handlers with the open elements' local names, outermost first. */
function walk(bytes: Uint8Array, part: string, handlers: XmlHandlers): void {
  let xml: string
  try {
    xml = UTF8.decode(bytes)
  } catch {
    throw new ParseFailed("malformed", `${part} is not UTF-8 XML`)
  }
  const stack: string[] = []
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const element = { name: localName(name), attrs }
        stack.push(element.name)
        handlers.open?.(element, stack)
      },
      onclosetag(name) {
        stack.pop()
        handlers.close?.(localName(name), stack)
      },
      ontext(text) {
        handlers.text?.(text, stack)
      },
    },
    { xmlMode: true }
  )
  parser.write(xml)
  parser.end()
}

function read(zip: ZipArchive, part: string): Uint8Array {
  if (!zip.has(part)) {
    throw new ParseFailed("malformed", `the package has no part ${part}`)
  }
  return zip.read(part)
}

/** The main part's name, from `[Content_Types].xml`; refuses a package of another kind. */
function mainPart(zip: ZipArchive, format: OfficeFormat): string {
  if (!zip.has("[Content_Types].xml")) {
    throw new ParseFailed(
      "unsupported",
      "the archive is not an Office Open XML package"
    )
  }
  const found: string[] = []
  walk(zip.read("[Content_Types].xml"), "[Content_Types].xml", {
    open(element) {
      if (
        element.name === "Override" &&
        attr(element, "ContentType") === MAIN_PART[format]
      ) {
        found.push((attr(element, "PartName") ?? "").replace(/^\//, ""))
      }
    },
  })
  const [part] = found
  if (part === undefined) {
    throw new ParseFailed(
      "unsupported",
      `the package is not a ${format} document`
    )
  }
  return part
}

type Relationship = { type: string; target: string }

/** The internal relationships of `part`, by id, with targets resolved to part names. */
function relationships(
  zip: ZipArchive,
  part: string
): Map<string, Relationship> {
  const dir = posix.dirname(part)
  const relsPart = posix.join(dir, "_rels", `${posix.basename(part)}.rels`)
  const rels = new Map<string, Relationship>()
  if (!zip.has(relsPart)) return rels
  walk(zip.read(relsPart), relsPart, {
    open(element) {
      const id = attr(element, "Id")
      const target = attr(element, "Target")
      if (
        element.name !== "Relationship" ||
        id === undefined ||
        target === undefined ||
        attr(element, "TargetMode") === "External"
      ) {
        return
      }
      rels.set(id, {
        type: attr(element, "Type") ?? "",
        target: target.startsWith("/")
          ? posix.normalize(target).slice(1)
          : posix.join(dir, target),
      })
    },
  })
  return rels
}

/** The part a relationship id names; a dangling id is a damaged package. */
function target(
  rels: ReadonlyMap<string, Relationship>,
  id: string | undefined,
  from: string
): string {
  const rel = id === undefined ? undefined : rels.get(id)
  if (rel === undefined) {
    throw new ParseFailed(
      "malformed",
      `${from} names a relationship it does not define`
    )
  }
  return rel.target
}

/** Collects lines, counting characters so a small part cannot expand past the output limit. */
class Lines {
  readonly lines: string[] = []
  private chars = 0
  private readonly outputChars: number

  constructor(outputChars: number) {
    this.outputChars = outputChars
  }

  push(line: string): void {
    for (const piece of splitLines(stripInvisible(line))) {
      this.chars += piece.length + 1
      if (this.chars > this.outputChars) {
        throw new ParseFailed(
          "oversize",
          `the text passes ${String(this.outputChars)} characters`
        )
      }
      this.lines.push(piece)
    }
  }
}

function hiding(element: Element): boolean {
  const value = attr(element, "val")
  return value === undefined || !["0", "false", "off"].includes(value)
}

/** The paragraphs of a Word body, one per line; runs marked hidden (`w:vanish`) are dropped. */
function docxLines(bytes: Uint8Array, part: string, out: Lines): void {
  let line = ""
  let hidden = false
  const flush = () => {
    out.push(line)
    line = ""
  }
  walk(bytes, part, {
    open(element, stack) {
      if (stack.includes("Fallback")) return
      const parent = stack.at(-2)
      if (element.name === "p") {
        if (line !== "") flush()
      } else if (element.name === "r") {
        hidden = false
      } else if (element.name === "vanish" && parent === "rPr") {
        if (stack.at(-3) === "r") hidden = hiding(element)
      } else if (parent === "r" && !hidden) {
        if (element.name === "tab") line += "\t"
        if (element.name === "br" || element.name === "cr") line += "\n"
      }
    },
    close(name, stack) {
      if (name === "p" && !stack.includes("Fallback")) flush()
    },
    text(text, stack) {
      if (
        stack.at(-1) === "t" &&
        stack.at(-2) === "r" &&
        !hidden &&
        !stack.includes("Fallback")
      ) {
        line += text
      }
    },
  })
  if (line !== "") flush()
}

/** The paragraphs of one slide's text (DrawingML), one per line. */
function slideLines(bytes: Uint8Array, part: string, out: Lines): void {
  let line: string | null = null
  walk(bytes, part, {
    open(element, stack) {
      if (stack.includes("Fallback")) return
      if (element.name === "p") line = ""
      else if (element.name === "br" && line !== null) line += "\n"
    },
    close(name, stack) {
      if (name === "p" && line !== null && !stack.includes("Fallback")) {
        out.push(line)
        line = null
      }
    },
    text(text, stack) {
      if (
        stack.at(-1) === "t" &&
        line !== null &&
        !stack.includes("Fallback")
      ) {
        line += text
      }
    },
  })
}

function docx(zip: ZipArchive, main: string, limits: ParseLimits): Section[] {
  const out = new Lines(limits.outputChars)
  docxLines(read(zip, main), main, out)
  return [{ lines: out.lines }]
}

function pptx(zip: ZipArchive, main: string, limits: ParseLimits): Section[] {
  const rels = relationships(zip, main)
  const slides: string[] = []
  walk(read(zip, main), main, {
    open(element, stack) {
      if (element.name === "sldId" && stack.at(-2) === "sldIdLst") {
        slides.push(target(rels, relId(element), main))
      }
    },
  })
  const out = new Lines(limits.outputChars)
  return slides.map((slide, index) => {
    const start = out.lines.length
    slideLines(read(zip, slide), slide, out)
    return { page: index + 1, lines: out.lines.slice(start) }
  })
}

/** The text of each shared string, in order; phonetic guides (`rPh`) are not text. */
function sharedStrings(bytes: Uint8Array, part: string): string[] {
  const strings: string[] = []
  let current: string | null = null
  walk(bytes, part, {
    open(element) {
      if (element.name === "si") current = ""
    },
    close(name) {
      if (name === "si" && current !== null) {
        strings.push(current)
        current = null
      }
    },
    text(text, stack) {
      if (current !== null && stack.at(-1) === "t" && !stack.includes("rPh")) {
        current += text
      }
    },
  })
  return strings
}

/** `C7` is column 3 (counted from 1); null for a reference with no column letters. */
export function columnOf(ref: string): number | null {
  const letters = /^([A-Z]+)\d*$/i.exec(ref)?.[1]
  if (letters === undefined) return null
  let column = 0
  for (const letter of letters.toUpperCase()) {
    column = column * 26 + letter.charCodeAt(0) - 64
    if (column > MAX_COLUMN) return MAX_COLUMN + 1
  }
  return column
}

type Cell = { column: number | null; type: string; value: string }

function cellText(
  cell: Cell,
  strings: readonly string[],
  part: string
): string {
  switch (cell.type) {
    case "s": {
      const text = strings[Number(cell.value)]
      if (text === undefined) {
        throw new ParseFailed(
          "malformed",
          `${part} names shared string ${cell.value}, which does not exist`
        )
      }
      return text
    }
    case "b":
      return cell.value === "1" ? "TRUE" : "FALSE"
    default:
      return cell.value
  }
}

/** One line per row that holds a value, cells separated by tabs at their columns. */
function sheetLines(
  bytes: Uint8Array,
  part: string,
  strings: readonly string[],
  out: Lines
): void {
  let row: string[] = []
  let cell: Cell | null = null
  walk(bytes, part, {
    open(element) {
      if (element.name === "row") row = []
      else if (element.name === "c") {
        const ref = attr(element, "r")
        const column = ref === undefined ? null : columnOf(ref)
        if (column !== null && column > MAX_COLUMN) {
          throw new ParseFailed(
            "malformed",
            `${part} has a cell past column XFD`
          )
        }
        cell = { column, type: attr(element, "t") ?? "n", value: "" }
      }
    },
    close(name) {
      if (name === "c" && cell !== null) {
        const text = cellText(cell, strings, part)
        const at = cell.column === null ? row.length : cell.column - 1
        while (row.length < at) row.push("")
        row[at] = text
        cell = null
      } else if (name === "row") {
        const line = row.join("\t").replace(/\t+$/, "")
        if (line !== "") out.push(line)
      }
    },
    text(text, stack) {
      const inner = stack.at(-1)
      const value = inner === "v" || (inner === "t" && stack.includes("is"))
      if (cell !== null && value && !stack.includes("rPh")) cell.value += text
    },
  })
}

function xlsx(zip: ZipArchive, main: string, limits: ParseLimits): Section[] {
  const rels = relationships(zip, main)
  const sheets: Array<{ name: string; part: string }> = []
  walk(read(zip, main), main, {
    open(element, stack) {
      if (element.name !== "sheet" || stack.at(-2) !== "sheets") return
      if (attr(element, "state") === "hidden") return
      if (attr(element, "state") === "veryHidden") return
      sheets.push({
        name: attr(element, "name") ?? "",
        part: target(rels, relId(element), main),
      })
    },
  })
  const shared = [...rels.values()].find(
    (rel) => rel.type === `${REL_TYPE}sharedStrings`
  )
  const strings =
    shared === undefined
      ? []
      : sharedStrings(read(zip, shared.target), shared.target)
  const out = new Lines(limits.outputChars)
  return sheets.map((sheet, index) => {
    const start = out.lines.length
    out.push(sheet.name)
    sheetLines(read(zip, sheet.part), sheet.part, strings, out)
    return { page: index + 1, lines: out.lines.slice(start) }
  })
}

/**
 * The text of a Word document (one section, no pages), a workbook (a page per visible sheet,
 * opening with its name) or a presentation (a page per slide).
 */
export function parseOffice(
  raw: Uint8Array,
  format: OfficeFormat,
  limits: ParseLimits,
  zipLimits?: Readonly<ZipLimits>
): { sections: Section[]; pages: number | null } {
  const zip = openZip(raw, zipLimits)
  const main = mainPart(zip, format)
  switch (format) {
    case "docx":
      return { sections: docx(zip, main, limits), pages: null }
    case "xlsx": {
      const sections = xlsx(zip, main, limits)
      return { sections, pages: sections.length }
    }
    case "pptx": {
      const sections = pptx(zip, main, limits)
      return { sections, pages: sections.length }
    }
  }
}
