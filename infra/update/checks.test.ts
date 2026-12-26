import { describe, expect, it } from "vitest"

import { askChecks, jobsUrl, runsUrl, type Ask, type Checks } from "./checks.ts"
import {
  answered,
  job,
  jobsAnswer,
  RUN,
  runsAnswer,
  workflowRun,
  type Answer,
  type Entry,
} from "./github.test-support.ts"
import { NEW, OLD } from "./test-support.ts"

const run = (change: Entry = {}) => workflowRun(NEW, change)
const jobOf = (change: Entry = {}) => job(NEW, change)
const CODEQL = { id: 7, path: ".github/workflows/codeql.yml" }

/** What `askChecks` makes of these answers, and what it asked for. */
async function ask(
  answers: Record<string, Answer | undefined>
): Promise<{ checks: Checks; asked: string[] }> {
  const asked: string[] = []
  const github: Ask = (url) => {
    asked.push(url)
    if (!(url in answers)) return Promise.reject(new Error(`asked ${url}`))
    return Promise.resolve(answers[url])
  }
  return { checks: await askChecks(github, NEW), asked }
}
const judged = async (runs: Entry[], jobs: Entry[] = [jobOf()]) =>
  (
    await ask({
      [runsUrl(NEW)]: runsAnswer(runs),
      [jobsUrl(RUN)]: jobsAnswer(jobs),
      [jobsUrl(7)]: jobsAnswer([
        jobOf({ name: "Analyze (rust)", run_id: 7 }),
        jobOf({ name: "Analyze (swift)", run_id: 7, conclusion: "cancelled" }),
      ]),
    })
  ).checks

describe("GitHub's checks of a commit", () => {
  it.each<[string, Entry[], Entry[] | undefined, Checks]>([
    ["the one run passed", [run()], undefined, { kind: "passed", notRun: [] }],
    [
      "another workflow's test was cancelled",
      [run(), run({ ...CODEQL, conclusion: "cancelled" })],
      undefined,
      { kind: "passed", notRun: ["Analyze (swift)"] },
    ],
    [
      "tests on other computers were cancelled or skipped",
      [run({ conclusion: "cancelled" })],
      [
        jobOf(),
        jobOf({ name: "gate tests (macos)", conclusion: "cancelled" }),
        jobOf({ name: "gate tests (macos)", conclusion: "cancelled" }),
        jobOf({ name: "file helper", conclusion: "skipped" }),
      ],
      { kind: "passed", notRun: ["gate tests (macos)", "file helper"] },
    ],
    ["there is no run yet", [], undefined, { kind: "waiting" }],
    ["only others ran", [run(CODEQL)], undefined, { kind: "waiting" }],
    [
      "one still runs",
      [run(), run({ ...CODEQL, status: "queued", conclusion: null })],
      undefined,
      { kind: "waiting" },
    ],
    [
      "a job runs again",
      [run()],
      [jobOf(), jobOf({ name: "x", status: "queued", conclusion: null })],
      { kind: "waiting" },
    ],
    [
      "another workflow failed",
      [run(), run({ ...CODEQL, conclusion: "failure" })],
      undefined,
      { kind: "failed" },
    ],
    [
      "it failed",
      [run({ conclusion: "failure" })],
      undefined,
      { kind: "failed" },
    ],
    [
      "it ended in a way this code does not know",
      [run({ conclusion: "something_new" })],
      undefined,
      { kind: "failed" },
    ],
    [
      "it ended without saying how",
      [run({ conclusion: null })],
      undefined,
      { kind: "failed" },
    ],
    [
      "a job failed in a run that says otherwise",
      [run()],
      [jobOf(), jobOf({ name: "x", conclusion: "failure" })],
      { kind: "failed" },
    ],
    [
      "the test that matters is missing",
      [run()],
      [jobOf({ name: "changes" })],
      { kind: "failed" },
    ],
    [
      "the test that matters was cancelled",
      [run({ conclusion: "cancelled" })],
      [jobOf({ conclusion: "cancelled" })],
      { kind: "failed" },
    ],
    [
      "one of two of the test that matters was cancelled",
      [run()],
      [jobOf({ conclusion: "cancelled" }), jobOf()],
      { kind: "failed" },
    ],
  ])("when %s", async (_, runs, jobs, checks) => {
    expect(await judged(runs, jobs)).toEqual(checks)
  })

  it("asks about the push to main alone, so a stranger's pull request changes nothing", async () => {
    const { checks, asked } = await ask({
      [runsUrl(NEW)]: runsAnswer([run()]),
      [jobsUrl(RUN)]: jobsAnswer([jobOf()]),
    })
    expect(checks.kind).toBe("passed")
    expect(asked).toEqual([
      `https://api.github.com/repos/mgwedd/eido/actions/runs?head_sha=${NEW}&event=push&branch=main&per_page=100`,
      `https://api.github.com/repos/mgwedd/eido/actions/runs/${String(RUN)}/jobs?filter=latest&per_page=100`,
    ])
  })

  it("cleans the names it shows", async () => {
    const name = "tests\u202e on\n a   Mac"
    expect(
      await judged(
        [run({ conclusion: "cancelled" })],
        [
          jobOf(),
          jobOf({ name, conclusion: "cancelled" }),
          jobOf({ name: "\u200b", conclusion: "skipped" }),
        ]
      )
    ).toEqual({ kind: "passed", notRun: ["tests on a Mac"] })
  })

  it.each<[string, Answer | undefined, string]>([
    ["no answer", undefined, "offline"],
    ["too many questions", answered({}, 403), "refused"],
    ["an unknown commit", answered({}, 422), "refused"],
    ["a page that is not JSON", { status: 200, body: "<html>" }, "refused"],
    ["a list", answered([]), "refused"],
    ["no count", answered({ workflow_runs: [] }), "refused"],
    ["no list", answered({ total_count: 0 }), "refused"],
    ["fewer runs than it counts", runsAnswer([run()], 2), "refused"],
    [
      "a run that is none",
      answered({ total_count: 1, workflow_runs: [7] }),
      "refused",
    ],
    [
      "a run of another commit",
      runsAnswer([run({ head_sha: OLD })]),
      "refused",
    ],
    [
      "a run of a pull request",
      runsAnswer([run({ event: "pull_request" })]),
      "refused",
    ],
    [
      "a run of another branch",
      runsAnswer([run({ head_branch: "x" })]),
      "refused",
    ],
    ["a run without a number", runsAnswer([run({ id: "1/../2" })]), "refused"],
    ["a run without a workflow", runsAnswer([run({ path: null })]), "refused"],
    ["a run without a status", runsAnswer([run({ status: 1 })]), "refused"],
    [
      "more than one page holds",
      runsAnswer(Array.from({ length: 101 }, () => run())),
      "refused",
    ],
    [
      "more workflows to look into than eido has",
      runsAnswer(Array.from({ length: 9 }, () => run())),
      "refused",
    ],
  ])("takes %s for no pass", async (_, value, kind) => {
    expect((await ask({ [runsUrl(NEW)]: value })).checks).toEqual({ kind })
  })

  it.each<[string, Answer | undefined, string]>([
    ["no answer", undefined, "offline"],
    ["a refusal", answered({}, 403), "refused"],
    ["a job of another run", jobsAnswer([jobOf({ run_id: 7 })]), "refused"],
    [
      "a job of another commit",
      jobsAnswer([jobOf({ head_sha: OLD })]),
      "refused",
    ],
    ["a job without a name", jobsAnswer([jobOf({ name: 1 })]), "refused"],
    [
      "a job that is none",
      answered({ total_count: 1, jobs: [null] }),
      "refused",
    ],
  ])("takes %s about the jobs for no pass", async (_, value, kind) => {
    const { checks } = await ask({
      [runsUrl(NEW)]: runsAnswer([run()]),
      [jobsUrl(RUN)]: value,
    })
    expect(checks).toEqual({ kind })
  })

  it("takes an answer over the cap for no pass", async () => {
    const huge: Ask = () => Promise.reject(new Error("too large"))
    expect(await askChecks(huge, NEW)).toEqual({ kind: "refused" })
  })

  it("asks nothing for a name that is no commit", async () => {
    const asked: string[] = []
    const none: Ask = (url) => {
      asked.push(url)
      return Promise.resolve(undefined)
    }
    expect(await askChecks(none, "main?x=")).toEqual({ kind: "refused" })
    expect(asked).toEqual([])
  })
})
