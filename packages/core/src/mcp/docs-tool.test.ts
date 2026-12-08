import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createDocsTool,
  loadSections,
  NOT_DOCUMENTED,
  parseDocsArgs,
  parseSections,
} from "./docs-tool"

// Fixture docs, written to a temp directory named `docs` so file paths read like the repo's.
let parent: string
let root: string

beforeAll(async () => {
  parent = await mkdtemp(path.join(os.tmpdir(), "eido-docs-tool-"))
  root = path.join(parent, "docs")
  await mkdir(path.join(root, "reference"), { recursive: true })
  await mkdir(path.join(root, "adr"), { recursive: true })
  await writeFile(
    path.join(root, "reference", "settings.md"),
    [
      "# Settings",
      "",
      "Intro to the settings page.",
      "",
      "## Connector pinning",
      "",
      "Pinning a connector records its manifest hash. The owner signs the pin with a passkey; the pin",
      "takes effect only after the assertion verifies.",
      "",
      "## Dev panel",
      "",
      "The dev panel shows logs under next dev.",
      "",
    ].join("\n")
  )
  await writeFile(
    path.join(root, "adr", "0009-step-up.md"),
    [
      "# 9. Step-up tiers",
      "",
      "## Decision",
      "",
      "Elevated actions need a fresh passkey elevation that lasts five minutes.",
      "",
      "```md",
      "# Not a heading",
      "```",
      "",
    ].join("\n")
  )
  await writeFile(
    path.join(root, "overview.md"),
    "# Overview\n\nThe assistant runs a local model for every turn.\n"
  )
  await writeFile(
    path.join(root, "long.md"),
    `# Long page\n\n${"marmalade jar label\n".repeat(200)}`
  )
  await writeFile(path.join(root, "notes.txt"), "# Settings\nnot markdown\n")
})

afterAll(async () => {
  await rm(parent, { recursive: true, force: true })
})

describe("parseSections", () => {
  it("builds a heading trail and keeps headings inside code fences as text", () => {
    const sections = parseSections(
      "docs/x.md",
      "# A\n\nintro\n\n## B\n\nbody\n\n```\n# fake\n```\n\n## C\n\nmore\n"
    )
    expect(sections.map((s) => s.heading)).toEqual(["A", "A > B", "A > C"])
    expect(sections[1]?.text).toContain("# fake")
  })

  it("names a file's text before its first heading after the file", () => {
    const sections = parseSections("docs/x.md", "lead text\n\n# A\n\nbody\n")
    expect(sections[0]).toEqual({
      file: "docs/x.md",
      heading: "x.md",
      text: "lead text",
    })
  })
})

describe("loadSections", () => {
  it("reads top-level, reference and adr markdown and skips other files", async () => {
    const sections = await loadSections(root)
    const files = [...new Set(sections.map((s) => s.file))].sort()
    expect(files).toEqual([
      "docs/adr/0009-step-up.md",
      "docs/long.md",
      "docs/overview.md",
      "docs/reference/settings.md",
    ])
  })

  it("returns nothing for a missing directory", async () => {
    expect(await loadSections(path.join(parent, "absent"))).toEqual([])
  })
})

describe("docs tool", () => {
  const run = async (query: string, limit?: number) => {
    const tool = createDocsTool({ root })
    const parsed = tool.parse(
      limit === undefined ? { query } : { query, limit }
    )
    if (!parsed.ok) throw new Error(parsed.reason)
    return tool.run(parsed.value)
  }

  it("answers a question about a setting with the section, its file and heading", async () => {
    const result = await run("how do I pin a connector")
    expect(result.type).toBe("text")
    if (result.type !== "text") return
    expect(
      result.text.startsWith(
        "docs/reference/settings.md > Settings > Connector pinning"
      )
    ).toBe(true)
    expect(result.text).toContain("manifest hash")
    expect(result.text).not.toContain("dev panel shows logs")
  })

  it("answers a question about behaviour from a decision record", async () => {
    const result = await run("how long does elevation last")
    if (result.type !== "text") throw new Error("expected text")
    expect(result.text).toContain(
      "docs/adr/0009-step-up.md > 9. Step-up tiers > Decision"
    )
    expect(result.text).toContain("five minutes")
  })

  it("says not documented on a miss, with no guess", async () => {
    const result = await run("zebra telescope calibration")
    expect(result).toEqual({
      type: "text",
      text: NOT_DOCUMENTED,
      data: { matches: [] },
    })
  })

  it("says not documented when only stopwords are asked", async () => {
    const result = await run("what is the")
    if (result.type !== "text") throw new Error("expected text")
    expect(result.text).toBe(NOT_DOCUMENTED)
  })

  it("does not return a section that matches fewer than half the query words", async () => {
    const result = await run("connector zebra telescope calibration")
    if (result.type !== "text") throw new Error("expected text")
    expect(result.text).toBe(NOT_DOCUMENTED)
  })

  it("honours the limit", async () => {
    const result = await run("settings connector dev panel model", 1)
    if (result.type !== "text") throw new Error("expected text")
    expect(result.data?.matches).toHaveLength(1)
  })

  it("cuts a long section at a line end and says so", async () => {
    const result = await run("marmalade jar label")
    if (result.type !== "text") throw new Error("expected text")
    const body = result.text.slice(result.text.indexOf("\n") + 1)
    expect(body.endsWith("\n[cut]")).toBe(true)
    expect(body.length).toBeLessThanOrEqual(1506)
    expect(
      body
        .split("\n")
        .slice(0, -1)
        .every(
          (l) => l === "marmalade jar label" || l === "# Long page" || l === ""
        )
    ).toBe(true)
  })
})

describe("docs tool arguments", () => {
  it.each([
    [null, "arguments must be an object"],
    [[], "arguments must be an object"],
    [{}, "query must be a non-empty string"],
    [{ query: "   " }, "query must be a non-empty string"],
    [{ query: 4 }, "query must be a non-empty string"],
    [{ query: "x".repeat(201) }, "query is over 200 characters"],
    [{ query: "a", extra: 1 }, "unknown argument extra"],
    [{ query: "a", limit: 0 }, "limit must be a whole number from 1 to 5"],
    [{ query: "a", limit: 6 }, "limit must be a whole number from 1 to 5"],
    [{ query: "a", limit: 1.5 }, "limit must be a whole number from 1 to 5"],
    [{ query: "a", limit: "2" }, "limit must be a whole number from 1 to 5"],
  ])("refuses %j", (args, reason) => {
    expect(parseDocsArgs(args)).toEqual({ ok: false, reason })
  })

  it("defaults the limit to 3", () => {
    expect(parseDocsArgs({ query: "a" })).toEqual({
      ok: true,
      value: { query: "a", limit: 3 },
    })
  })
})
