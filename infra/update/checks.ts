// Whether GitHub ran eido's tests on a commit and they passed. The answer decides which code is
// offered to the owner, so it is read strictly: anything unexpected counts as not passed. The
// request carries no token and nothing about the owner (check-no-telemetry.ts names the address).
import { isCommit } from "./layout.ts"

/** GitHub Actions. A check another app gives the same name proves nothing. */
export const ACTIONS_APP_ID = 15368
/** The job that runs every check (.github/workflows/ci.yml). */
export const REQUIRED_CHECK = "check"

const API = "https://api.github.com/repos/mgwedd/eido"
const PER_PAGE = 100
const MAX_PAGES = 5
/** One page of 100 checks is about 300 kB. */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024
export const ANSWER_MS = 10_000
const MAX_NOT_RUN = 40

export const checksUrl = (commit: string, page: number, api = API): string =>
  `${api}/commits/${commit}/check-runs?per_page=${String(PER_PAGE)}&page=${String(page)}`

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

type CheckRun = {
  name: string
  status: string
  conclusion: string | null
  app: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** One page, or undefined when any part of it is not what GitHub documents. */
function parsePage(
  body: string,
  commit: string
): { total: number; runs: CheckRun[] } | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const { total_count: total, check_runs: list } = value
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(list) ||
    list.length > PER_PAGE
  )
    return undefined
  const runs: CheckRun[] = []
  for (const entry of list as unknown[]) {
    if (!isRecord(entry)) return undefined
    const { name, status, conclusion, head_sha: sha, app } = entry
    if (
      typeof name !== "string" ||
      typeof status !== "string" ||
      (conclusion !== null && typeof conclusion !== "string") ||
      sha !== commit ||
      !isRecord(app) ||
      typeof app["id"] !== "number"
    )
      return undefined
    runs.push({ name, status, conclusion, app: app["id"] })
  }
  return { total, runs }
}

const NOT_RUN = new Set(["cancelled", "skipped", "stale"])
const FINE = new Set(["success", "neutral"])

/** What the checks of a commit say together. */
export function judge(all: readonly CheckRun[]): Checks {
  const runs = all.filter(({ app }) => app === ACTIONS_APP_ID)
  const ended = runs.filter(({ status }) => status === "completed")
  // Anything that is not known to be fine or not run counts as failed, new kinds included.
  if (
    ended.some(
      ({ conclusion }) =>
        conclusion === null ||
        (!FINE.has(conclusion) && !NOT_RUN.has(conclusion))
    )
  )
    return { kind: "failed" }
  // GitHub adds a run a moment after the commit, so none yet means wait.
  if (ended.length < runs.length || runs.length === 0)
    return { kind: "waiting" }
  const required = runs.filter(({ name }) => name === REQUIRED_CHECK)
  if (required.length === 0) return { kind: "waiting" }
  if (!required.some(({ conclusion }) => conclusion === "success"))
    return { kind: "failed" }
  return {
    kind: "passed",
    notRun: [
      ...new Set(
        ended
          .filter(({ conclusion }) => NOT_RUN.has(conclusion ?? ""))
          .map(({ name }) => [...name].slice(0, 80).join(""))
          .filter((name) => name !== "")
      ),
    ].slice(0, MAX_NOT_RUN),
  }
}

/** Asks GitHub for the checks of `commit`. Never throws. */
export async function askChecks(
  ask: Ask,
  commit: string,
  api?: string
): Promise<Checks> {
  if (!isCommit(commit)) return { kind: "refused" }
  const runs: CheckRun[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    let answer: Awaited<ReturnType<Ask>>
    try {
      answer = await ask(checksUrl(commit, page, api))
    } catch {
      return { kind: "refused" }
    }
    if (answer === undefined) return { kind: "offline" }
    if (answer.status !== 200) return { kind: "refused" }
    const parsed = parsePage(answer.body, commit)
    if (parsed === undefined) return { kind: "refused" }
    runs.push(...parsed.runs)
    if (runs.length === parsed.total) return judge(runs)
    if (parsed.runs.length === 0) return { kind: "refused" }
  }
  return { kind: "refused" }
}
