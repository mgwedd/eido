import type { StackTrial } from "./generated/types"

// A trial start (ADR 0024): the updater starts the gate and core of a new version with
// `EIDO_TRIAL=1` before it goes live. Each opens and migrates its database, checks its settings and
// answers one question on its own loopback port. Nothing else of it runs.

/** `1` makes a start a trial. Only the updater sets it: `stack.env` cannot hold it. */
export const TRIAL_ENV = "EIDO_TRIAL"
/** The commit a process was started from; the stack and the updater set it. */
export const RUNNING_COMMIT_ENV = "EIDO_RUNNING_COMMIT"
export const TRIAL_PATH = "/trial"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether this start is a trial. Any value but `1` or nothing throws: a trial that was misspelled
 * must never become a live start.
 */
export function trialRequested(env: Env): boolean {
  const value = env[TRIAL_ENV] ?? ""
  if (value !== "" && value !== "1")
    throw new Error(`${TRIAL_ENV} must be 1 or unset`)
  return value === "1"
}

/** The trial's commit, for its answer: left out when the environment names none. */
export function trialCommit(env: Env): Pick<StackTrial, "commit"> {
  const commit = env[RUNNING_COMMIT_ENV] ?? ""
  return /^[0-9a-f]{40}$/.test(commit) ? { commit } : {}
}

/**
 * The only answers of a process in a trial: its result to `GET /trial` on its own loopback
 * address, and 503 to everything else, whatever `tailscale serve` forwards included.
 */
export function trialReply(
  trial: StackTrial,
  listenHost: string,
  request: { method: string; path: string; host: string | undefined }
): { status: number; body: StackTrial | { code: string; message: string } } {
  if (
    request.method === "GET" &&
    request.path === TRIAL_PATH &&
    request.host === listenHost
  )
    return { status: 200, body: trial }
  return {
    status: 503,
    body: {
      code: "unavailable",
      message: "eido is trying a new version and is back in a minute",
    },
  }
}
