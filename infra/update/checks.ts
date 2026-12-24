// Whether GitHub ran eido's tests on a commit of `main` and they passed. The answer decides which
// code is offered to the owner, so it is read strictly: anything unexpected counts as not passed.
// The request carries no token and nothing about the owner or this Mac.
//
// Only the runs that the push to `main` started are asked about. Anybody can open a pull request
// whose newest commit is one of `main`'s, and its runs stand on the same commit: they must neither
// hold an update back nor stand in for a test that did not pass. What else `main` asks of a pull
// request (its title, the search for leaked secrets) was settled before the merge and is not run
// again on `main`, so there is nothing to ask about it here.
import { isCommit } from "./layout.ts"
import { plain } from "./notes.ts"

/** The workflow and its job that runs every check. */
export const REQUIRED_WORKFLOW = ".github/workflows/ci.yml"
export const REQUIRED_CHECK = "check"

const API = "https://api.github.com/repos/mgwedd/eido"
const PER_PAGE = 100
/** Workflows whose jobs are read, each of them one question to GitHub. */
const MAX_RUNS = 8
/** A run is about 15 kB, a job with its steps about 5 kB. */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024
export const ANSWER_MS = 10_000
const MAX_NOT_RUN = 40

export const runsUrl = (commit: string, api = API): string =>
  `${api}/actions/runs?head_sha=${commit}&event=push&branch=main&per_page=${String(PER_PAGE)}`
export const jobsUrl = (run: number, api = API): string =>
  `${api}/actions/runs/${String(run)}/jobs?filter=latest&per_page=${String(PER_PAGE)}`

/** The status and body of a GET, or undefined when GitHub cannot be reached. Throws on an answer over the cap. */
export type Ask = (
  url: string
) => Promise<{ status: number; body: string } | undefined>

export type Checks =
  | { kind: "passed"; notRun: string[] }
  | { kind: "waiting" }
  | { kind: "failed" }
  | { kind: "offline" }
  | { kind: "refused" }

type Ran = { status: string; conclusion: string | null }
type WorkflowRun = Ran & { id: number; path: string }
type Job = Ran & { name: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseRan = (value: Record<string, unknown>): Ran | undefined => {
  const { status, conclusion } = value
  return typeof status === "string" &&
    (conclusion === null || typeof conclusion === "string")
    ? { status, conclusion }
    : undefined
}

const parseRun = (value: unknown, commit: string): WorkflowRun | undefined => {
  if (!isRecord(value)) return undefined
  const { id, path, event, head_branch: branch, head_sha: sha } = value
  const ran = parseRan(value)
  return ran !== undefined &&
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    id > 0 &&
    typeof path === "string" &&
    event === "push" &&
    branch === "main" &&
    sha === commit
    ? { ...ran, id, path }
    : undefined
}

const parseJob = (
  value: unknown,
  commit: string,
  run: number
): Job | undefined => {
  if (!isRecord(value)) return undefined
  const { name, run_id: of, head_sha: sha } = value
  const ran = parseRan(value)
  return ran !== undefined &&
    typeof name === "string" &&
    of === run &&
    sha === commit
    ? { ...ran, name }
    : undefined
}

/** The whole list under `key`, or undefined when any part of it is not what GitHub documents. */
function parseList<T>(
  body: string,
  key: string,
  parse: (entry: unknown) => T | undefined
): T[] | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  const list = isRecord(value) ? value[key] : undefined
  if (!isRecord(value) || !Array.isArray(list)) return undefined
  // One page holds more than eido has; a list that goes on is not one to judge by.
  if (value["total_count"] !== list.length || list.length > PER_PAGE)
    return undefined
  const entries = list.map(parse)
  return entries.every((entry) => entry !== undefined) ? entries : undefined
}

const NOT_RUN = new Set(["cancelled", "skipped", "stale"])
const FINE = new Set(["success", "neutral"])

const notRun = ({ conclusion }: Ran): boolean => NOT_RUN.has(conclusion ?? "")
/** Anything that is not known to be fine or not run counts as failed, new kinds included. */
const failed = ({ status, conclusion }: Ran): boolean =>
  status === "completed" &&
  (conclusion === null || (!FINE.has(conclusion) && !NOT_RUN.has(conclusion)))

/** What stands in the way of all of these having passed; undefined when nothing does. */
const hold = (all: readonly Ran[]): "failed" | "waiting" | undefined =>
  all.some(failed)
    ? "failed"
    : all.length === 0 || all.some(({ status }) => status !== "completed")
      ? "waiting"
      : undefined

/** Asks GitHub for the checks of `commit`. Never throws. */
export async function askChecks(
  ask: Ask,
  commit: string,
  api?: string
): Promise<Checks> {
  if (!isCommit(commit)) return { kind: "refused" }
  const listOf = async <T>(
    url: string,
    key: string,
    parse: (entry: unknown) => T | undefined
  ): Promise<T[] | "offline" | "refused"> => {
    let answer: Awaited<ReturnType<Ask>>
    try {
      answer = await ask(url)
    } catch {
      return "refused"
    }
    if (answer === undefined) return "offline"
    if (answer.status !== 200) return "refused"
    return parseList(answer.body, key, parse) ?? "refused"
  }

  const runs = await listOf(runsUrl(commit, api), "workflow_runs", (entry) =>
    parseRun(entry, commit)
  )
  if (typeof runs === "string") return { kind: runs }
  // GitHub adds a run a moment after the commit, so none yet means wait.
  const held = hold(runs)
  if (held !== undefined) return { kind: held }
  if (!runs.some(({ path }) => path === REQUIRED_WORKFLOW))
    return { kind: "waiting" }

  // A run that went well as a whole needs no closer look, but the one that must have passed does.
  const closer = runs.filter(
    (run) => run.path === REQUIRED_WORKFLOW || notRun(run)
  )
  if (closer.length > MAX_RUNS) return { kind: "refused" }
  const names: string[] = []
  for (const run of closer) {
    const jobs = await listOf(jobsUrl(run.id, api), "jobs", (entry) =>
      parseJob(entry, commit, run.id)
    )
    if (typeof jobs === "string") return { kind: jobs }
    const stopped = hold(jobs)
    if (stopped !== undefined) return { kind: stopped }
    if (run.path === REQUIRED_WORKFLOW) {
      const required = jobs.filter(({ name }) => name === REQUIRED_CHECK)
      if (
        required.length === 0 ||
        !required.every(({ conclusion }) => conclusion === "success")
      )
        return { kind: "failed" }
    }
    names.push(...jobs.filter(notRun).map(({ name }) => plain(name, 80)))
  }
  return {
    kind: "passed",
    notRun: [...new Set(names)]
      .filter((name) => name !== "")
      .slice(0, MAX_NOT_RUN),
  }
}
