import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import {
  checkRepo,
  compareSettings,
  describeProblems,
  findDocNames,
  findSourceNames,
  hasProblems,
  isReadingSource,
} from "./check-docs-settings.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

describe("findSourceNames", () => {
  test("collects whole names from code, sorted and without repeats", () => {
    const names = findSourceNames([
      {
        path: "packages/core/src/a.ts",
        text: 'const a = env["EIDO_ZETA"]\nconst b = env["EIDO_ALPHA"] ?? env["EIDO_ZETA"]',
      },
      { path: "infra/stack/b.ts", text: "read(env, 'EIDO_MIDDLE_ONE')" },
    ])
    expect(names).toEqual(["EIDO_ALPHA", "EIDO_MIDDLE_ONE", "EIDO_ZETA"])
  })

  test("takes no name from a prefix, a longer identifier or a comment line", () => {
    const names = findSourceNames([
      {
        path: "packages/gate/src/a.ts",
        text: [
          "const prefix = `EIDO_BRIDGE_${suffix}`",
          "const marker = '__EIDO_KEEP__'",
          "const id = DEFAULT_EIDO_PORT",
          "// EIDO_IN_LINE_COMMENT is mentioned here",
          "  * EIDO_IN_BLOCK_COMMENT too",
          "/* EIDO_IN_OPENING_COMMENT */",
          "const real = env.EIDO_REAL",
        ].join("\n"),
      },
    ])
    expect(names).toEqual(["EIDO_REAL"])
  })

  test("skips tests, fixtures, generated code and files outside the scanned roots", () => {
    const text = 'env["EIDO_ONLY_IN_SKIPPED"]'
    const names = findSourceNames(
      [
        "packages/core/src/a.test.ts",
        "apps/web/test/a.ts",
        "apps/web/lib/a.test-support.ts",
        "packages/schemas/src/generated/a.ts",
        "fixtures/a.ts",
        "docs/a.ts",
        "packages/core/src/a.json",
        "packages/core/src/a.d.ts",
      ].map((path) => ({ path, text }))
    )
    expect(names).toEqual([])
  })

  test("reads Swift and AppleScript sources", () => {
    expect(isReadingSource("apps/helper/Sources/A.swift")).toBe(true)
    expect(isReadingSource("infra/host/a.applescript")).toBe(true)
    expect(isReadingSource("apps/helper/Tests/A.swift")).toBe(false)
  })
})

describe("findDocNames", () => {
  test("counts a name only when it is the whole of a ### or #### heading", () => {
    const markdown = [
      "# Settings",
      "### `EIDO_DOCUMENTED`",
      "Mentions `EIDO_IN_PROSE` and sits next to a table.",
      "| `EIDO_IN_TABLE` | 1 |",
      "#### `EIDO_NESTED`",
      "## `EIDO_TOO_SHALLOW`",
      "### EIDO_NO_BACKTICKS",
      "### `EIDO_WITH_TEXT` and more",
    ].join("\n")
    expect(findDocNames(markdown)).toEqual(["EIDO_DOCUMENTED", "EIDO_NESTED"])
  })
})

describe("compareSettings", () => {
  test("reports a name the code reads and the page lacks", () => {
    const problems = compareSettings(["EIDO_A", "EIDO_B"], ["EIDO_A"])
    expect(problems).toEqual({
      undocumented: ["EIDO_B"],
      unread: [],
      duplicated: [],
    })
    expect(hasProblems(problems)).toBe(true)
    expect(describeProblems(problems)).toContain(
      'EIDO_B is read by code but has no "### `EIDO_B`" entry'
    )
  })

  test("reports a documented name no code reads", () => {
    const problems = compareSettings(["EIDO_A"], ["EIDO_A", "EIDO_GONE"])
    expect(problems).toEqual({
      undocumented: [],
      unread: ["EIDO_GONE"],
      duplicated: [],
    })
    expect(hasProblems(problems)).toBe(true)
    expect(describeProblems(problems)).toContain(
      "EIDO_GONE is documented in docs/reference/settings.md but no non-test code reads it"
    )
  })

  test("reports a name documented twice", () => {
    const problems = compareSettings(["EIDO_A"], ["EIDO_A", "EIDO_A"])
    expect(problems.duplicated).toEqual(["EIDO_A"])
    expect(hasProblems(problems)).toBe(true)
  })

  test("passes when the two sides agree", () => {
    const problems = compareSettings(["EIDO_A", "EIDO_B"], ["EIDO_B", "EIDO_A"])
    expect(hasProblems(problems)).toBe(false)
    expect(describeProblems(problems)).toBe("")
  })

  test("an ignored name needs no entry, and an entry for it is reported as unread", () => {
    const ignored = [{ name: "EIDO_DELIMITER" }]
    expect(hasProblems(compareSettings(["EIDO_DELIMITER"], [], ignored))).toBe(
      false
    )
    expect(
      compareSettings(["EIDO_DELIMITER"], ["EIDO_DELIMITER"], ignored).unread
    ).toEqual(["EIDO_DELIMITER"])
  })
})

describe("checkRepo", () => {
  test("the repository's settings page and code agree", () => {
    const result = checkRepo(ROOT)
    expect(describeProblems(result)).toBe("")
  })
})
