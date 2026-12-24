import { describe, expect, test } from "vitest"
import {
  ISOLATION_TESTS,
  REQUIRED_TESTS,
  findMissingTests,
  findToolsWithoutArea,
  findWaysAround,
} from "./check-invariant-tests.ts"

describe("findMissingTests", () => {
  test("passes when every required name is quoted in its file", () => {
    const read = (path: string) =>
      REQUIRED_TESTS.filter(([p]) => p === path)
        .map(([, name]) => `test("${name}", () => {})`)
        .join("\n")
    expect(findMissingTests(REQUIRED_TESTS, read)).toEqual([])
  })

  test("reports a renamed or removed test", () => {
    const required: [string, string][] = [
      ["a.test.ts", "invariant: one"],
      ["a.test.ts", "invariant: two"],
    ]
    expect(
      findMissingTests(required, () => 'test("invariant: one", () => {})')
    ).toEqual(["a.test.ts: invariant: two"])
  })

  test("does not accept the name without its quotes", () => {
    expect(
      findMissingTests(
        [["a.test.ts", "invariant: one"]],
        () => "invariant: one"
      )
    ).toHaveLength(1)
  })

  test("lists the named invariants of the gate and the shared rules", () => {
    expect(REQUIRED_TESTS.length).toBeGreaterThan(0)
    for (const [path, name] of REQUIRED_TESTS) {
      expect(path).toMatch(/^packages\/(gate|schemas)\/.*\.test\.ts$/)
      expect(name).toMatch(/^invariant: /)
    }
  })

  test("lists the isolation tests in the gate and the data plane", () => {
    for (const [path, name] of ISOLATION_TESTS) {
      expect(path).toMatch(/^packages\/(gate|core)\/.*\.test\.ts$/)
      expect(name).toMatch(/^isolation: /)
    }
  })
})

describe("findWaysAround", () => {
  const gate = "packages/gate/src/internal"
  const reads = "SELECT payload_json FROM approved_policy WHERE id = 1"

  test("reports gate code that reads a table the access rules replaced", () => {
    expect(
      findWaysAround([
        [`${gate}/policy.ts`, reads],
        [
          `${gate}/assistant/x.ts`,
          'table: "approved_assistant_access" as const',
        ],
        [`${gate}/accessible.ts`, reads],
        [`${gate}/other.ts`, "approved_access_rules"],
      ])
    ).toEqual([
      `${gate}/policy.ts reads a table the access rules replaced`,
      `${gate}/assistant/x.ts reads a table the access rules replaced`,
      `${gate}/accessible.ts reads a table the access rules replaced`,
    ])
  })

  test("leaves the code that derives the first rules, and the tests, alone", () => {
    for (const path of [
      "access/old-settings.ts",
      "policy.test.ts",
      "access/old.test-support.ts",
      "test-fixtures.ts",
      "control-db.ts",
      "control-checkpoint.ts",
    ])
      expect(findWaysAround([[`${gate}/${path}`, reads]])).toEqual([])
  })
})

describe("findToolsWithoutArea", () => {
  const catalogue = (...tools: string[]) =>
    `export const ASSISTANT_TOOLS: readonly AssistantTool[] = [\n${tools
      .map((tool) => `  {\n${tool}\n  },\n`)
      .join("")}]\n`

  test("reports a tool with no area, or an empty list of them", () => {
    expect(
      findToolsWithoutArea(
        catalogue(
          '    name: "a",\n    areas: ["todos"],',
          '    name: "b",\n    areas: "status",',
          '    name: "c",',
          '    name: "d",\n    areas: [],'
        )
      )
    ).toEqual(["c has no area", "d has no area"])
  })

  test("does not pass a catalogue it cannot find", () => {
    expect(findToolsWithoutArea("")).toHaveLength(1)
    expect(findToolsWithoutArea(catalogue())).toHaveLength(1)
  })
})
