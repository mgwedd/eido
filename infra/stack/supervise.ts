// Starting the processes in order, waiting for each to answer, and stopping them again. Effects
// (spawning, signals, HTTP, the clock) are passed in, so the order and the stop rules are tested
// without a real process.
import type { Fetch } from "../tailscale/measure.ts"
import type { Mode, ProcessName, ProcessSpec } from "./config.ts"
import type { ProcessControl } from "./process-control.ts"

export type Launched = {
  pid: number
  /** Resolves with the exit code (null when killed by a signal) once the process exits. */
  exited: Promise<number | null>
}

/** The HTTP status `url` answers with, or undefined when nothing answers. */
export type Probe = (url: string) => Promise<number | undefined>

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> }

export const POLL_MS = 250

export const answers = (status: number | undefined): boolean =>
  status !== undefined && status < 500

/**
 * What a process that runs but fails its health check says is wrong, in its own words (core's
 * `{ error: { message } }`). Undefined when it is well, or says nothing.
 */
export async function healthProblem(
  fetch: Fetch,
  url: string
): Promise<string | undefined> {
  try {
    const response = await fetch(url)
    if (answers(response.status)) return undefined
    const body = JSON.parse(await response.text()) as {
      error?: { message?: unknown }
    }
    const message = body.error?.message
    return typeof message === "string" ? message : undefined
  } catch {
    return undefined
  }
}

/**
 * Waits until `spec` answers its health check (and `alsoReady`, when given, holds). Fails when
 * the process exits first or the spec's timeout passes.
 */
export async function waitReady(
  spec: ProcessSpec,
  launched: Launched,
  deps: { probe: Probe; clock: Clock; alsoReady?: () => boolean }
): Promise<string | undefined> {
  let exit: { code: number | null } | undefined
  void launched.exited.then((code) => {
    exit = { code }
  })
  const deadline = deps.clock.now() + spec.readyTimeoutMs
  for (;;) {
    // Let a pending exit settle before probing, so a crash is reported as a crash.
    await Promise.resolve()
    if (exit !== undefined)
      return `${spec.name} exited with code ${String(exit.code)} before it answered`
    if (
      (deps.alsoReady?.() ?? true) &&
      answers(await deps.probe(spec.healthUrl))
    )
      return undefined
    if (deps.clock.now() >= deadline)
      return `${spec.name} did not answer ${spec.healthUrl} within ${spec.readyTimeoutMs / 1000} s`
    await deps.clock.sleep(POLL_MS)
  }
}

export type Started = { spec: ProcessSpec; launched: Launched }

/**
 * Launches the processes one at a time, in the order given, and starts the next only once the
 * one before it answers. On a failure it stops there: the caller stops what did start. `wanted` says
 * no once the owner stopped eido meanwhile: then nothing more is started, and nothing has failed. A
 * launch that throws, such as one with no room to write its pid file, is a failure like any other.
 */
export async function startInOrder(
  specs: readonly ProcessSpec[],
  deps: {
    launch: (spec: ProcessSpec) => Launched
    ready: (
      spec: ProcessSpec,
      launched: Launched
    ) => Promise<string | undefined>
    wanted?: () => boolean
  }
): Promise<{ started: Started[]; failure?: string; stopped?: true }> {
  const started: Started[] = []
  const stopped = () => deps.wanted?.() === false
  for (const spec of specs) {
    if (stopped()) return { started, stopped: true }
    let launched: Launched
    try {
      launched = deps.launch(spec)
    } catch (error) {
      return {
        started,
        failure: `${spec.name} did not start: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    started.push({ spec, launched })
    const failure = await deps.ready(spec, launched)
    if (stopped()) return { started, stopped: true }
    if (failure !== undefined) return { started, failure }
  }
  return { started }
}

/** What a pid file holds: the process group leader and how to recognise it again. */
export type PidRecord = {
  name: ProcessName
  pid: number
  marker: string
  mode: Mode
  /** When the stack started it (epoch ms); absent in a file an older stack wrote. */
  startedAt?: number
}

/** The clock can be set just after a boot, so a record this close to it is taken as started since. */
const BOOT_SLACK_MS = 60_000

/**
 * Whether the record looks older than the last boot, so its pid may name something else now. A clock
 * that was wrong at boot and set right later gives the same answer for a process that still runs, so
 * this never overrules a live command line that carries the marker.
 */
const fromEarlierBoot = (record: PidRecord, bootedAt: number): boolean =>
  record.startedAt !== undefined && record.startedAt < bootedAt - BOOT_SLACK_MS

const NAMES: readonly string[] = ["gate", "core", "web"]

export function parsePidRecord(text: string): PidRecord | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const { name, pid, marker, mode, startedAt } = value as Record<
    string,
    unknown
  >
  if (
    typeof name !== "string" ||
    !NAMES.includes(name) ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    typeof marker !== "string" ||
    marker === "" ||
    (mode !== "dev" && mode !== "prod")
  )
    return undefined
  return {
    name: name as ProcessName,
    pid,
    marker,
    mode,
    ...(typeof startedAt === "number" && Number.isFinite(startedAt)
      ? { startedAt }
      : {}),
  }
}

export type Signal = "SIGTERM" | "SIGKILL"

export type StopDeps = {
  /** The pid's command line, or undefined when no such process runs. */
  argsOf: (pid: number) => Promise<string | undefined>
  /** Signals the process group led by `pid`. */
  signalGroup?: (pid: number, signal: Signal) => void
  /** Whether any process is left in the group led by `pid`. */
  groupAlive?: (pid: number) => boolean
  /** Process-control adapter. Overrides signalGroup and groupAlive when supplied. */
  control?: Pick<ProcessControl, "isAlive" | "stop" | "kill">
  /** When the machine booted (epoch ms). */
  bootedAt: () => number
  clock: Clock
}

export const STOP_GRACE_MS = 10_000
/**
 * Next waits for every open connection when it is asked to stop, also for one a browser opened ahead
 * and never used. It holds nothing that could be lost, so nobody waits long for it.
 */
export const WEB_STOP_GRACE_MS = 2_000

export type StopOutcome = "stopped" | "killed" | "not running" | "not ours"

async function waitGone(
  pid: number,
  deps: StopDeps,
  ms: number
): Promise<boolean> {
  const isAlive = async () =>
    deps.control !== undefined
      ? await deps.control.isAlive(pid)
      : (deps.groupAlive?.(pid) ?? false)
  const deadline = deps.clock.now() + ms
  while (await isAlive()) {
    if (deps.clock.now() >= deadline) return false
    await deps.clock.sleep(POLL_MS)
  }
  return true
}

/**
 * Stops the process group a pid file names: SIGTERM, then SIGKILL after the grace period (or taskkill
 * on win32). A pid whose command line no longer carries the marker belongs to something else now and
 * is left alone. A group whose leader is gone but whose children remain is still stopped, unless the
 * record is from before the last boot: no command line is left to tell whose group it is.
 */
export async function stopRecord(
  record: PidRecord,
  deps: StopDeps
): Promise<StopOutcome> {
  const isAlive = async () =>
    deps.control !== undefined
      ? await deps.control.isAlive(record.pid)
      : (deps.groupAlive?.(record.pid) ?? false)
  const args = await deps.argsOf(record.pid)
  if (args === undefined) {
    if (!(await isAlive())) return "not running"
    if (fromEarlierBoot(record, deps.bootedAt())) return "not ours"
  } else if (!args.includes(record.marker)) {
    return "not ours"
  }
  if (deps.control !== undefined) {
    await deps.control.stop(record.pid)
  } else {
    deps.signalGroup?.(record.pid, "SIGTERM")
  }
  const grace = record.name === "web" ? WEB_STOP_GRACE_MS : STOP_GRACE_MS
  if (await waitGone(record.pid, deps, grace)) return "stopped"
  if (deps.control !== undefined) {
    await deps.control.kill(record.pid)
  } else {
    deps.signalGroup?.(record.pid, "SIGKILL")
  }
  await waitGone(record.pid, deps, 2_000)
  return "killed"
}

/** Whether the record names a live process that still carries the stack's marker. */
export const recordRuns = async (
  record: PidRecord,
  argsOf: StopDeps["argsOf"]
): Promise<boolean> =>
  (await argsOf(record.pid))?.includes(record.marker) === true

/** Splits a stream into lines and writes each with `prefix`; `flush` writes a trailing partial line. */
export function lineWriter(prefix: string, write: (line: string) => void) {
  let pending = ""
  return {
    push(chunk: string): void {
      const parts = (pending + chunk).split("\n")
      pending = parts.pop() ?? ""
      for (const part of parts) write(`${prefix}${part}`)
    },
    flush(): void {
      if (pending !== "") write(`${prefix}${pending}`)
      pending = ""
    },
  }
}
