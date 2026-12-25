import { describe, expect, it } from "vitest"
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/index"
import { planSections, SECTION_TASK } from "./sections"
import type { Section } from "./sections"

// Where a mail too long for one section is cut: what one section holds may be masked and leave the
// Mac, and masking finds a number or a name only when it is whole.

const textOf = ({ content }: Section): string =>
  [
    ...plainContent(content, ESTIMATE_BOUNDARY)
      .replace(SECTION_TASK, "")
      .matchAll(/<material [^>]*>\n([\s\S]*?)\n<\/material/g),
  ]
    .map(([, body = ""]) => body)
    .join("")

const sectionsOf = (body: string, budget = 200) =>
  planSections(
    { kind: "thread", threadId: "t", messages: [{ id: "m1", body }] },
    budget
  ).sections

const LINE =
  "the bulbs went in along the fence and the soil is good this year. "

describe("a mail longer than a section", () => {
  it.each([
    "4242 4242 4242 4242",
    "+1 555 010 4477",
    "48213377",
    "Dana Whitlock",
    "Dana\nWhitlock",
    "dana.whitlock@greenhouse.example",
    "42 Juniper Lane",
    "3 March 2027",
  ])("is never cut inside %j, wherever that stands", (detail) => {
    const before = LINE.repeat(20)
    let cuts = 0
    for (let at = 300; at < 420; at += 1) {
      const body = `${before.slice(0, at).trimEnd()} ${detail} ${LINE.repeat(12)}`
      const sections = sectionsOf(body.trimEnd())
      cuts += sections.length - 1
      expect(sections.map(({ torn }) => torn)).not.toContain(true)
      expect(
        sections.filter((section) => textOf(section).includes(detail))
      ).toHaveLength(1)
    }
    expect(cuts).toBeGreaterThan(120)
  })

  it("is cut at a line first, then after a sentence, then at a space", () => {
    const [byLine] = sectionsOf(
      `${"one two. ".repeat(40)}\n${"three ".repeat(60)}`
    )
    expect(byLine && textOf(byLine).trimEnd()).toMatch(/two\.$/)
    const words = "alpha beta gamma. delta epsilon "
    for (const section of sectionsOf(words.repeat(60)).slice(0, -1))
      expect(textOf(section).trimEnd()).toMatch(/gamma\.$/)
    for (const section of sectionsOf("alpha beta ".repeat(200)))
      expect(textOf(section).trim()).toMatch(
        /^(?:alpha|beta)\b.*(?:alpha|beta)$/
      )
  })

  it("loses no character", () => {
    const body = `${LINE.repeat(30)}Dana Whitlock\n${LINE.repeat(30)}end`
    expect(sectionsOf(body).map(textOf).join("")).toBe(body)
  })

  it("says so of every section that had no place to be cut at", () => {
    const sections = sectionsOf(
      `${LINE.repeat(3)}\n\n${"4821".repeat(500)}\n\n${LINE.repeat(3)}`
    )
    const cut = sections.filter((section) => /\d/.test(textOf(section)))
    expect(cut.length).toBeGreaterThan(2)
    expect(cut.map(({ torn }) => torn)).not.toContain(false)
    // The halves of one that is cut again say so too.
    expect(cut[0]?.halve()?.map(({ torn }) => torn)).toEqual([true, true])
    expect(sections.some(({ torn }) => !torn)).toBe(true)
  })

  it("is cut in a script without spaces after a sentence", () => {
    const sections = sectionsOf(
      "\u82b1\u58c7\u306e\u571f\u3092\u5165\u308c\u66ff\u3048\u305f\u3002".repeat(
        60
      )
    )
    expect(sections.length).toBeGreaterThan(2)
    for (const section of sections) {
      expect(section.torn).toBe(false)
      expect(textOf(section)).toMatch(/\u3002$/)
    }
  })
})

describe("a section halved again", () => {
  it("keeps a number or a name whole as well", () => {
    for (let at = 200; at < 260; at += 1) {
      const body = `${LINE.repeat(8).slice(0, at).trimEnd()} Dana Whitlock ${LINE.repeat(3)}`
      const [only] = sectionsOf(body.trimEnd(), 2_000)
      const halves = only?.halve() ?? []
      expect(halves).toHaveLength(2)
      expect(halves.map(({ torn }) => torn)).toEqual([false, false])
      expect(
        halves.filter((half) => textOf(half).includes("Dana Whitlock"))
      ).toHaveLength(1)
    }
  })
})
