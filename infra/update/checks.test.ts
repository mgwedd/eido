import { describe, expect, it } from "vitest"

import {
  ACTIONS_APP_ID,
  askChecks,
  checksUrl,
  type Ask,
  type Checks,
} from "./checks.ts"
import { NEW, OLD } from "./test-support.ts"

type Run = Record<string, unknown>
const check = (change: Run = {}): Run => ({
  name: "check",
  status: "completed",
  conclusion: "success",
  head_sha: NEW,
  app: { id: ACTIONS_APP_ID },
  ...change,
})
const page = (runs: unknown[], total = runs.length) => ({
  status: 200,
  body: JSON.stringify({ total_count: total, check_runs: runs }),
})
const answer =
  (value: { status: number; body: string } | undefined): Ask =>
  () =>
    Promise.resolve(value)

describe("GitHub's checks of a commit", () => {
  it.each<[string, Run[], Checks]>([
    ["pass", [check()], { kind: "passed", notRun: [] }],
    [
      "pass, with what was not run",
      [
        check(),
        check({ name: "mac", conclusion: "cancelled" }),
        check({ name: "win", conclusion: "skipped" }),
        check({ name: "win", conclusion: "skipped" }),
        check({ name: "old", conclusion: "stale" }),
        check({ name: "lint", conclusion: "neutral" }),
      ],
      { kind: "passed", notRun: ["mac", "win", "old"] },
    ],
    [
      "pass when another app's own check failed",
      [check(), check({ app: { id: 1 }, conclusion: "failure" })],
      { kind: "passed", notRun: [] },
    ],
    ["wait when there are none yet", [], { kind: "waiting" }],
    [
      "wait while one still runs",
      [
        check(),
        check({ name: "mac", status: "in_progress", conclusion: null }),
      ],
      { kind: "waiting" },
    ],
    [
      "wait when only another app has a check of that name",
      [check({ app: { id: 1 } })],
      { kind: "waiting" },
    ],
    [
      "wait when the one that counts is not there yet",
      [check({ name: "title" })],
      { kind: "waiting" },
    ],
    [
      "fail when the one that counts was cancelled",
      [check({ conclusion: "cancelled" })],
      { kind: "failed" },
    ],
    ...(["failure", "timed_out", "startup_failure", "brand_new"] as const).map(
      (conclusion): [string, Run[], Checks] => [
        `fail when any other ended with ${conclusion}`,
        [check(), check({ name: "mac", conclusion })],
        { kind: "failed" },
      ]
    ),
    [
      "fail when one ended without saying how",
      [check(), check({ name: "mac", conclusion: null })],
      { kind: "failed" },
    ],
  ])("%s", async (_, runs, expected) => {
    expect(await askChecks(answer(page(runs)), NEW)).toEqual(expected)
  })

  it.each<[string, { status: number; body: string } | undefined, string]>([
    ["no answer", undefined, "offline"],
    ["too many questions", { status: 403, body: "{}" }, "refused"],
    ["an unknown commit", { status: 422, body: "{}" }, "refused"],
    ["a page that is not JSON", { status: 200, body: "<html>" }, "refused"],
    ["a list", { status: 200, body: "[]" }, "refused"],
    ["no count", { status: 200, body: '{"check_runs":[]}' }, "refused"],
    [
      "a negative count",
      { status: 200, body: '{"total_count":-1,"check_runs":[]}' },
      "refused",
    ],
    ["fewer checks than it counts", page([], 2), "refused"],
    ["a check that is none", page([7]), "refused"],
    ["a check of another commit", page([check({ head_sha: OLD })]), "refused"],
    ["a check without its app", page([check({ app: null })]), "refused"],
    ["an app without a number", page([check({ app: { id: "x" } })]), "refused"],
    ["a name that is none", page([check({ name: 1 })]), "refused"],
    [
      "more checks than one page holds",
      page(Array.from({ length: 101 }, () => check())),
      "refused",
    ],
  ])("takes %s for no pass", async (_, value, kind) => {
    expect(await askChecks(answer(value), NEW)).toEqual({ kind })
  })

  it("takes an answer over the cap for no pass", async () => {
    const huge: Ask = () => Promise.reject(new Error("too large"))
    expect(await askChecks(huge, NEW)).toEqual({ kind: "refused" })
  })

  it("asks nothing for a name that is no commit", async () => {
    const asked: string[] = []
    const ask: Ask = (url) => {
      asked.push(url)
      return Promise.resolve(undefined)
    }
    expect(await askChecks(ask, "main?x=")).toEqual({ kind: "refused" })
    expect(asked).toEqual([])
  })

  it("reads every page, and gives up on an answer without an end", async () => {
    const runs = Array.from({ length: 150 }, (_, i) =>
      check(i === 149 ? { name: "last", conclusion: "failure" } : {})
    )
    const asked: string[] = []
    const paged: Ask = (url) => {
      asked.push(url)
      const at = (Number(new URL(url).searchParams.get("page")) - 1) * 100
      return Promise.resolve(page(runs.slice(at, at + 100), 150))
    }
    expect(await askChecks(paged, NEW)).toEqual({ kind: "failed" })
    expect(asked).toEqual([checksUrl(NEW, 1), checksUrl(NEW, 2)])
    expect(asked[0]).toBe(
      `https://api.github.com/repos/mgwedd/eido/commits/${NEW}/check-runs?per_page=100&page=1`
    )
    const endless = answer(page(runs.slice(0, 100), 100_000))
    expect(await askChecks(endless, NEW)).toEqual({ kind: "refused" })
  })
})
