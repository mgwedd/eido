import { describe, expect, it } from "vitest"
import { ap, docx, pptx, wp, xlsx, zip } from "./fixtures.test-support"
import { buildText } from "./offsets"
import { columnOf, parseOffice } from "./office"
import type { OfficeFormat } from "./office"
import { DEFAULT_LIMITS, ParseFailed, resolveLimits } from "./types"
import { openZip } from "./zip"

function textOf(raw: Uint8Array, format: OfficeFormat): string {
  return buildText(parseOffice(raw, format, DEFAULT_LIMITS).sections).text
}

function refusal(run: () => unknown): [string, string] {
  try {
    run()
  } catch (error) {
    if (error instanceof ParseFailed) return [error.reason, error.message]
    throw error
  }
  throw new Error("expected a ParseFailed")
}

describe("docx", () => {
  it("reads paragraphs, tabs, breaks and entities as lines", () => {
    const raw = docx(
      wp("Lorem ", "ipsum") +
        "<w:p/>" +
        '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>' +
        "<w:r><w:t>dolor</w:t><w:tab/><w:t>sit</w:t><w:br/><w:t>amet &amp; café</w:t></w:r></w:p>"
    )
    expect(parseOffice(raw, "docx", DEFAULT_LIMITS)).toEqual({
      sections: [{ lines: ["Lorem ipsum", "", "dolor\tsit", "amet & café"] }],
      pages: null,
    })
  })

  it("drops hidden runs, deleted text, field codes and fallback copies", () => {
    const raw = docx(
      "<w:p>" +
        "<w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden instruction</w:t></w:r>" +
        '<w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>shown</w:t></w:r>' +
        "<w:del><w:r><w:delText>deleted</w:delText></w:r></w:del>" +
        "<w:r><w:instrText>PAGE</w:instrText></w:r>" +
        "<w:ins><w:r><w:t> inserted</w:t></w:r></w:ins>" +
        "</w:p>" +
        "<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>box</w:t></w:r></w:p></mc:Choice>" +
        "<mc:Fallback><w:p><w:r><w:t>box copy</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>" +
        wp("zero​width")
    )
    expect(textOf(raw, "docx")).toBe("shown inserted\nbox\nzerowidth")
  })

  it("is unsupported when the package is another kind of Office file", () => {
    expect(
      refusal(() => parseOffice(pptx([ap("x")]), "docx", DEFAULT_LIMITS))
    ).toEqual(["unsupported", "the package is not a docx document"])
  })

  it("is unsupported for a ZIP that is not an Office package", () => {
    const plain = zip([{ name: "notes.txt", data: "Lorem" }])
    expect(refusal(() => parseOffice(plain, "docx", DEFAULT_LIMITS))).toEqual([
      "unsupported",
      "the archive is not an Office Open XML package",
    ])
  })

  it("is malformed when the main part is missing or not UTF-8", () => {
    const missing = zip(
      entries(docx(wp("x"))).filter((e) => e.name !== "word/document.xml")
    )
    expect(refusal(() => parseOffice(missing, "docx", DEFAULT_LIMITS))).toEqual(
      ["malformed", "the package has no part word/document.xml"]
    )
    const bad = replaceEntry(
      docx(""),
      "word/document.xml",
      Uint8Array.from([0x3c, 0x61, 0xff, 0x3e])
    )
    expect(refusal(() => parseOffice(bad, "docx", DEFAULT_LIMITS))).toEqual([
      "malformed",
      "word/document.xml is not UTF-8 XML",
    ])
  })

  it("is oversize when a small part expands past the output limit", () => {
    const raw = docx(wp("Lorem ipsum dolor"))
    const limits = resolveLimits({ outputChars: 10 })
    expect(refusal(() => parseOffice(raw, "docx", limits))).toEqual([
      "oversize",
      "the text passes 10 characters",
    ])
  })
})

describe("xlsx", () => {
  const rows =
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
    '<row r="2"><c r="A2"><v>42.5</v></c><c r="B2" t="b"><v>1</v></c>' +
    '<c r="C2" t="inlineStr"><is><r><t>in</t></r><r><t>line</t></r></is></c>' +
    '<c r="D2" t="str"><f>A2*2</f><v>85</v></c><c r="E2" t="b"><v>0</v></c></row>' +
    '<row r="3"><c r="A3" s="1"/></row>' +
    '<row r="4"><c t="s"><v>2</v></c><c t="e"><v>#DIV/0!</v></c></row>'

  it("reads visible sheets in order, a page each, cells tab-separated at their columns", () => {
    const raw = xlsx(
      [
        { name: "Lorem", rows },
        {
          name: "Hidden",
          rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row>',
          state: "hidden",
        },
        {
          name: "Secret",
          rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row>',
          state: "veryHidden",
        },
        {
          name: "Ipsum",
          rows: '<row r="5"><c r="B5" t="s"><v>3</v></c></row>',
        },
      ],
      ["Name", "Total", "multi\nline", "café &amp; co"]
    )
    expect(parseOffice(raw, "xlsx", DEFAULT_LIMITS)).toEqual({
      sections: [
        {
          page: 1,
          lines: [
            "Lorem",
            "Name\t\tTotal",
            "42.5\tTRUE\tinline\t85\tFALSE",
            "multi",
            "line\t#DIV/0!",
          ],
        },
        { page: 2, lines: ["Ipsum", "\tcafé & co"] },
      ],
      pages: 2,
    })
  })

  it("is malformed when a cell names a shared string that does not exist", () => {
    const raw = xlsx(
      [{ name: "S", rows: '<row><c t="s"><v>7</v></c></row>' }],
      []
    )
    expect(refusal(() => parseOffice(raw, "xlsx", DEFAULT_LIMITS))).toEqual([
      "malformed",
      "xl/worksheets/sheet1.xml names shared string 7, which does not exist",
    ])
  })

  it("is malformed for a cell past the last column", () => {
    const raw = xlsx(
      [{ name: "S", rows: '<row><c r="XFE1"><v>1</v></c></row>' }],
      []
    )
    expect(refusal(() => parseOffice(raw, "xlsx", DEFAULT_LIMITS))).toEqual([
      "malformed",
      "xl/worksheets/sheet1.xml has a cell past column XFD",
    ])
  })

  it("counts columns from cell references", () => {
    expect([
      columnOf("A1"),
      columnOf("z9"),
      columnOf("AA3"),
      columnOf("XFD1"),
      columnOf("1"),
    ]).toEqual([1, 26, 27, 16_384, null])
    expect(columnOf("ZZZZZZ1")).toBe(16_385)
  })
})

describe("pptx", () => {
  it("reads slides in presentation order, a page each, a line per paragraph", () => {
    const raw = pptx([
      ap("Lorem ", "ipsum") +
        "<a:p><a:r><a:t>dolor</a:t></a:r><a:br/><a:r><a:t>sit</a:t></a:r></a:p>",
      "",
      ap("amet") + '<a:p><a:fld type="slidenum"><a:t>3</a:t></a:fld></a:p>',
    ])
    expect(parseOffice(raw, "pptx", DEFAULT_LIMITS)).toEqual({
      sections: [
        { page: 1, lines: ["Lorem ipsum", "dolor", "sit"] },
        { page: 2, lines: [] },
        { page: 3, lines: ["amet", "3"] },
      ],
      pages: 3,
    })
  })

  it("is malformed when the slide list names a relationship that is not defined", () => {
    const raw = replaceEntry(
      pptx([ap("x")]),
      "ppt/_rels/presentation.xml.rels",
      new TextEncoder().encode("<Relationships/>")
    )
    expect(refusal(() => parseOffice(raw, "pptx", DEFAULT_LIMITS))).toEqual([
      "malformed",
      "ppt/presentation.xml names a relationship it does not define",
    ])
  })
})

/** The entries of an archive the fixtures built, as fixture entries (stored). */
function entries(raw: Uint8Array) {
  const archive = openZip(raw)
  return archive.names.map((name) => ({
    name,
    data: archive.read(name),
    stored: true,
  }))
}

function replaceEntry(
  raw: Uint8Array,
  name: string,
  data: Uint8Array
): Uint8Array {
  return zip(entries(raw).map((e) => (e.name === name ? { ...e, data } : e)))
}
