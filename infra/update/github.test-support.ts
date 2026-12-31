// What GitHub says about the tests of a commit, in the shape of its real answers.
import {
  jobsUrl,
  REQUIRED_CHECK,
  REQUIRED_WORKFLOW,
  runsUrl,
  type Ask,
} from "./checks.ts"

export type Entry = Record<string, unknown>
export const RUN = 51638645022

/** A run the push of `commit` to `main` started; the one of ci.yml unless told otherwise. */
export const workflowRun = (commit: string, change: Entry = {}): Entry => ({
  id: RUN,
  path: REQUIRED_WORKFLOW,
  event: "push",
  head_branch: "main",
  head_sha: commit,
  status: "completed",
  conclusion: "success",
  ...change,
})
export const job = (commit: string, change: Entry = {}): Entry => ({
  name: REQUIRED_CHECK,
  run_id: RUN,
  head_sha: commit,
  status: "completed",
  conclusion: "success",
  ...change,
})

export type Answer = { status: number; body: string }
export const answered = (value: unknown, status = 200): Answer => ({
  status,
  body: JSON.stringify(value),
})
export const runsAnswer = (runs: Entry[], total = runs.length): Answer =>
  answered({ total_count: total, workflow_runs: runs })
export const jobsAnswer = (jobs: Entry[], total = jobs.length): Answer =>
  answered({ total_count: total, jobs })

/** GitHub for a few commits, each with how its one run ended; a number is a refusal. */
export function github(
  answers: Record<string, string | number | undefined>
): Ask {
  const table = new Map<string, Answer | undefined>()
  for (const [index, [commit, says]] of Object.entries(answers).entries()) {
    const id = index + 1
    const ran =
      says === "running"
        ? { status: "in_progress", conclusion: null }
        : { conclusion: says }
    table.set(
      runsUrl(commit),
      says === "offline"
        ? undefined
        : typeof says === "number"
          ? answered({}, says)
          : runsAnswer([workflowRun(commit, { id, ...ran })])
    )
    table.set(jobsUrl(id), jobsAnswer([job(commit, { run_id: id, ...ran })]))
  }
  return (url) =>
    Promise.resolve(table.has(url) ? table.get(url) : runsAnswer([]))
}
