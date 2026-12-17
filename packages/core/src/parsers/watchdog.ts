import { isMainThread, Worker, workerData } from "node:worker_threads"

// Preloaded first into every parse child (`node --import`). The parent's wall-clock kill
// (sandbox.ts) is a timer in the parent, and the child leads its own process group, so once the
// parent is gone (crashed, killed, a test run cancelled) nothing stops the child: a parser looping
// on a hostile document would spin forever. This module starts a thread that keeps running while
// the parser spins the main thread, and kills the child's process group (and an OCR engine in it)
// when the parent dies or the deadline passes. The same file is the thread's entry; it imports
// nothing relative, so the thread runs it on Node's own type stripping with no preloads.

const PARENT_FLAG = "--parse-parent="
const DEADLINE_FLAG = "--parse-deadline="
/** How often the thread checks, in ms. */
export const WATCH_INTERVAL_MS = 100

export type Watch = {
  /** The process id of the parent that spawned the child. */
  parent: number
  /** Epoch ms after which the child kills itself. */
  deadline: number
}

/** The arguments that carry `watch` to the child, after its job path. */
export function watchArgs(watch: Watch): string[] {
  return [
    `${PARENT_FLAG}${String(watch.parent)}`,
    `${DEADLINE_FLAG}${String(watch.deadline)}`,
  ]
}

function flagValue(argv: readonly string[], flag: string): number | null {
  const arg = argv.find((value) => value.startsWith(flag))
  if (arg === undefined) return null
  const text = arg.slice(flag.length)
  if (!/^[1-9]\d*$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/** The watch a parse child was started with, or null in any other process. */
export function watchFromArgv(argv: readonly string[]): Watch | null {
  const parent = flagValue(argv, PARENT_FLAG)
  const deadline = flagValue(argv, DEADLINE_FLAG)
  return parent === null || deadline === null ? null : { parent, deadline }
}

function isWatch(value: unknown): value is Watch {
  return (
    typeof value === "object" &&
    value !== null &&
    "parent" in value &&
    "deadline" in value &&
    typeof value.parent === "number" &&
    typeof value.deadline === "number"
  )
}

type Kill = (pid: number, signal?: string | number) => unknown

/** Whether `pid` runs. Only ESRCH means gone: EPERM (a sandbox denying the probe) is alive. */
export function isAlive(
  pid: number,
  kill: Kill = (target, signal) => process.kill(target, signal)
): boolean {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return !(
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
    )
  }
}

/**
 * Whether the child must die: its deadline passed, or its parent is gone. On POSIX an orphan is
 * re-parented, so its parent id changes; on Windows it does not, so the parent is probed too.
 */
export function mustDie(
  watch: Watch,
  now: number,
  ppid: number,
  alive: (pid: number) => boolean
): boolean {
  return now >= watch.deadline || ppid !== watch.parent || !alive(watch.parent)
}

/** Kills the child's process group (the child leads it), or the child alone on Windows. */
export function killChild(platform: string, pid: number, kill: Kill): void {
  kill(platform === "win32" ? pid : -pid, "SIGKILL")
}

/** One check by the watchdog thread; `kill` both probes the parent and kills the child. */
export function check(
  watch: Watch,
  kill: Kill = (target, signal) => process.kill(target, signal)
): void {
  if (mustDie(watch, Date.now(), process.ppid, (pid) => isAlive(pid, kill))) {
    killChild(process.platform, process.pid, kill)
  }
}

/** The thread's body: checks now and then every interval. Null when started without a watch. */
export function watchThread(data: unknown): NodeJS.Timeout | null {
  if (!isWatch(data)) return null
  check(data)
  return setInterval(() => check(data), WATCH_INTERVAL_MS)
}

/** Starts the watchdog thread; it does not keep the child alive. */
export function startWatchdog(watch: Watch): Worker {
  const thread = new Worker(new URL(import.meta.url), {
    workerData: watch,
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 16 },
  })
  thread.unref()
  return thread
}

if (isMainThread) {
  const watch = watchFromArgv(process.argv)
  if (watch !== null) startWatchdog(watch)
} else {
  watchThread(workerData)
}
