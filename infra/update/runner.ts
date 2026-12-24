// The process an update runs in: started by the supervisor or the terminal, in a session of its
// own, so it outlives both the login agent it unloads and the window it was started from. A small
// parent watches the one that does the work and starts it again when it dies, because by then the
// login agent may be unloaded and nothing else would notice until the next login.
import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

import { parseJournal } from "./journal.ts"
import { readText } from "./files.ts"
import type { AppLayout } from "./layout.ts"
import type { Mac } from "./run.ts"
import { createRun } from "./run.ts"

export const FRESH = "--fresh"
export const WORKER = "--worker"
const TRIES = 5
const AGAIN_MS = 1_000
const MAX_LOG_BYTES = 4 * 1024 * 1024

/** Opens the update's log for adding to; a log that grew large starts over. */
export function openLog(path: string): number {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    // The first update.
  }
  return openSync(path, size > MAX_LOG_BYTES ? "w" : "a", 0o600)
}

/** Starts the runner of the code at `repoRoot` and returns at once with its process id. */
export function startRunner(options: {
  repoRoot: string
  nodePath: string
  layout: AppLayout
  env: NodeJS.ProcessEnv
  fresh: boolean
}): number {
  const { repoRoot, fresh } = options
  const log = openLog(options.layout.log)
  try {
    const child = spawn(
      options.nodePath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        join(repoRoot, "infra", "ts-hooks.ts"),
        join(repoRoot, "infra", "update", "runner-main.ts"),
        ...(fresh ? [FRESH] : []),
      ],
      {
        cwd: join(repoRoot, "infra"),
        env: options.env,
        detached: true,
        stdio: ["ignore", log, log],
      }
    )
    child.on("error", () => undefined)
    child.unref()
    return child.pid ?? 0
  } finally {
    closeSync(log)
  }
}

/**
 * The parent: runs the worker until it ends by itself. Only the first one is fresh. When the tries
 * run out, eido may be stopped and its login agent unloaded, so `handOver` loads that again: its
 * supervisor waits, and goes on with the update for as long as it takes (turn.ts).
 */
export async function watchWorker(options: {
  fresh: boolean
  start: (fresh: boolean) => Promise<number | null>
  handOver: () => Promise<void>
  sleep: (ms: number) => Promise<void>
  out: (line: string) => void
}): Promise<number> {
  for (let tries = 0; tries < TRIES; tries++) {
    if (tries > 0) await options.sleep(AGAIN_MS)
    const code = await options.start(options.fresh && tries === 0)
    if (code === 0) return 0
    options.out(`update: the runner stopped (${String(code ?? "a signal")})`)
  }
  options.out("update: it goes on at the login agent's next try")
  await options.handOver()
  return 1
}

/** The worker. Being asked to stop only counts while nothing has been stopped or changed yet. */
export async function work(
  mac: Mac,
  fresh: boolean,
  onStop: (stop: () => void) => void,
  abort: () => void
): Promise<number> {
  onStop(() => {
    const text = mac.journal.read()
    const phase = text === undefined ? undefined : parseJournal(text).phase
    if (phase === "getting" || phase === "building") {
      mac.out("update: stopping, as asked")
      abort()
    } else mac.out("update: too far along to stop; it ends by itself")
  })
  const outcome = await createRun(mac)(fresh)
  mac.out(`update: ${outcome ?? "nothing to do"}`)
  return 0
}

/** The runner's own words for the terminal, from `offset` on. */
export const logFrom = (path: string, offset: number): string =>
  Buffer.from(readText(path) ?? "", "utf8")
    .subarray(offset)
    .toString("utf8")
