// The Eido Helper's own LaunchAgent `com.eido.eventkit-helper` (#1263, ADR 0020). macOS credits a
// Calendar or Reminders grant to the process that runs, so a Helper the gate spawned was credited
// to node. launchd now runs `eido-helper --eventkit-agent` on a socket in the stack's run
// directory, and the gate connects to it. The grant is asked for by `eido-helper --authorize`,
// run by launchd as a one-shot job (`com.eido.eventkit-helper.authorize`) so the prompt and the
// grant belong to eido-helper and not to the terminal that ran the install.
// The plist builders are pure; the flows take their effects (launchctl, files, clock) as deps.
import { posix } from "node:path"
import { escapeXml, parsePrint, type JobStatus } from "../llama/launchd.ts"

/** What one `launchctl` run returned; the same shape as `RunResult` in ports.ts, which imports config.ts. */
export type RunResult = { code: number; stdout: string; stderr: string }

export const EVENTKIT_AGENT_LABEL = "com.eido.eventkit-helper"
export const EVENTKIT_AUTHORIZE_LABEL = "com.eido.eventkit-helper.authorize"

/** Seconds launchd waits before restarting the agent, so a failing start does not spin. */
export const EVENTKIT_AGENT_THROTTLE_SECONDS = 10

/** The agent's private directory under the stack's run directory, and its socket in it. */
export const EVENTKIT_AGENT_DIR = "eventkit-helper"
export function eventKitHelperSocket(runDir: string): string {
  return posix.join(runDir, EVENTKIT_AGENT_DIR, "helper.sock")
}

export type EventKitAgentLayout = {
  plistPath: string
  authorizePlistPath: string
  logDir: string
  outLog: string
  errLog: string
  authorizeOutLog: string
  authorizeErrLog: string
}

/** launchd needs absolute paths: `~` is not expanded. */
export function eventKitAgentLayout(home: string): EventKitAgentLayout {
  const logDir = `${home}/Library/Logs/eido-dev`
  const agents = `${home}/Library/LaunchAgents`
  return {
    plistPath: `${agents}/${EVENTKIT_AGENT_LABEL}.plist`,
    authorizePlistPath: `${agents}/${EVENTKIT_AUTHORIZE_LABEL}.plist`,
    logDir,
    outLog: `${logDir}/eventkit-helper.out.log`,
    errLog: `${logDir}/eventkit-helper.err.log`,
    authorizeOutLog: `${logDir}/eventkit-helper-authorize.out.log`,
    authorizeErrLog: `${logDir}/eventkit-helper-authorize.err.log`,
  }
}

const str = (value: string) => `<string>${escapeXml(value)}</string>`

function plist(
  label: string,
  args: readonly string[],
  keepAlive: boolean,
  outLog: string,
  errLog: string
): string {
  const lines = args.map((arg) => `    ${str(arg)}`).join("\n")
  const restart = keepAlive
    ? `  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${EVENTKIT_AGENT_THROTTLE_SECONDS}</integer>
`
    : ""
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(label)}
  <key>ProgramArguments</key>
  <array>
${lines}
  </array>
  <key>RunAtLoad</key>
  <true/>
${restart}  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  ${str(outLog)}
  <key>StandardErrorPath</key>
  ${str(errLog)}
</dict>
</plist>
`
}

/** `eido-helper --eventkit-agent --socket <socket>`, kept alive and started at every login. */
export function eventKitAgentProgramArguments(
  helper: string,
  socket: string
): string[] {
  return [helper, "--eventkit-agent", "--socket", socket]
}

export function buildEventKitAgentPlist(input: {
  home: string
  helper: string
  socket: string
}): string {
  const paths = eventKitAgentLayout(input.home)
  return plist(
    EVENTKIT_AGENT_LABEL,
    eventKitAgentProgramArguments(input.helper, input.socket),
    true,
    paths.outLog,
    paths.errLog
  )
}

/** `eido-helper --authorize`, run once: it asks for both grants and prints what it got. */
export function buildAuthorizePlist(input: {
  home: string
  helper: string
}): string {
  const paths = eventKitAgentLayout(input.home)
  return plist(
    EVENTKIT_AUTHORIZE_LABEL,
    [input.helper, "--authorize"],
    false,
    paths.authorizeOutLog,
    paths.authorizeErrLog
  )
}

const target = (uid: number, label: string) => `gui/${uid}/${label}`
export const bootstrapArgs = (uid: number, plistPath: string): string[] => [
  "bootstrap",
  `gui/${uid}`,
  plistPath,
]
export const bootoutArgs = (uid: number, label: string): string[] => [
  "bootout",
  target(uid, label),
]
export const printArgs = (uid: number, label: string): string[] => [
  "print",
  target(uid, label),
]

export type EventKitAgentDeps = {
  uid: number
  home: string
  exec: (command: string, args: readonly string[]) => Promise<RunResult>
  files: {
    exists: (path: string) => boolean
    read: (path: string) => string | undefined
    write: (path: string, text: string) => void
    remove: (path: string) => void
    /** mkdir -p, then chmod 700. */
    ensurePrivateDir: (path: string) => void
  }
  now: () => number
  sleep: (ms: number) => Promise<void>
}

/** How long a load waits for launchd to finish tearing down the old job after bootout. */
export const UNLOAD_WAIT_MS = 10_000
const POLL_MS = 250
/** Bootstrap tries, a second apart: launchd can refuse one (error 5) just after an unload. */
const BOOTSTRAP_TRIES = 3

const failure = (step: string, run: RunResult) =>
  new Error(`launchctl ${step}: ${run.stderr.trim() || `exit ${run.code}`}`)

/** Boots `label` out when it is loaded and waits until launchd has let it go. */
export async function unload(
  deps: EventKitAgentDeps,
  label: string
): Promise<void> {
  const loaded = async () =>
    (await deps.exec("launchctl", printArgs(deps.uid, label))).code === 0
  if (!(await loaded())) return
  await deps.exec("launchctl", bootoutArgs(deps.uid, label))
  const deadline = deps.now() + UNLOAD_WAIT_MS
  while ((await loaded()) && deps.now() < deadline) await deps.sleep(POLL_MS)
}

export async function bootstrap(
  deps: EventKitAgentDeps,
  plistPath: string
): Promise<void> {
  let run = await deps.exec("launchctl", bootstrapArgs(deps.uid, plistPath))
  for (let tries = 1; run.code !== 0 && tries < BOOTSTRAP_TRIES; tries++) {
    await deps.sleep(1000)
    run = await deps.exec("launchctl", bootstrapArgs(deps.uid, plistPath))
  }
  if (run.code !== 0) throw failure("bootstrap", run)
}

/**
 * Writes the agent's plist and (re)loads it, so launchd runs the Helper now from the bytes just
 * installed and again at every login. The socket's directory is made private (0700) first: the
 * Helper does not make it, and the gate refuses a socket under a directory others can change.
 */
export async function loadEventKitAgent(
  deps: EventKitAgentDeps,
  input: { helper: string; socket: string }
): Promise<EventKitAgentLayout> {
  const paths = eventKitAgentLayout(deps.home)
  deps.files.ensurePrivateDir(posix.dirname(input.socket))
  deps.files.ensurePrivateDir(paths.logDir)
  await unload(deps, EVENTKIT_AGENT_LABEL)
  deps.files.write(
    paths.plistPath,
    buildEventKitAgentPlist({ home: deps.home, ...input })
  )
  await bootstrap(deps, paths.plistPath)
  return paths
}

/** How long authorize waits for the owner to answer the macOS prompts. */
export const AUTHORIZE_WAIT_MS = 300_000
const AUTHORIZE_POLL_MS = 500

export type AuthorizeResult = { calendars: boolean; reminders: boolean }

/** The Helper's one line of `--authorize` output, or undefined when it is not that line. */
export function parseAuthorize(text: string): AuthorizeResult | undefined {
  const line = text.trim().split("\n").at(-1) ?? ""
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "calendars" in parsed &&
    "reminders" in parsed &&
    typeof parsed.calendars === "boolean" &&
    typeof parsed.reminders === "boolean"
  )
    return { calendars: parsed.calendars, reminders: parsed.reminders }
  return undefined
}

/**
 * Runs `eido-helper --authorize` as a launchd job, so macOS asks for, and records, the grant for
 * eido-helper. Waits for its answer, then unloads the job and removes its plist. Throws when the
 * Helper gives no answer in `AUTHORIZE_WAIT_MS`.
 */
export async function authorizeEventKitHelper(
  deps: EventKitAgentDeps,
  helper: string
): Promise<AuthorizeResult> {
  const paths = eventKitAgentLayout(deps.home)
  deps.files.ensurePrivateDir(paths.logDir)
  await unload(deps, EVENTKIT_AUTHORIZE_LABEL)
  deps.files.remove(paths.authorizeOutLog)
  deps.files.write(
    paths.authorizePlistPath,
    buildAuthorizePlist({ home: deps.home, helper })
  )
  try {
    await bootstrap(deps, paths.authorizePlistPath)
    const deadline = deps.now() + AUTHORIZE_WAIT_MS
    for (;;) {
      const answer = parseAuthorize(
        deps.files.read(paths.authorizeOutLog) ?? ""
      )
      if (answer !== undefined) return answer
      if (deps.now() >= deadline)
        throw new Error(
          `eido-helper --authorize gave no answer in ${AUTHORIZE_WAIT_MS / 1000} s; see ${paths.authorizeErrLog}`
        )
      await deps.sleep(AUTHORIZE_POLL_MS)
    }
  } finally {
    await unload(deps, EVENTKIT_AUTHORIZE_LABEL)
    deps.files.remove(paths.authorizePlistPath)
  }
}

/** What `launchctl print` and the plist file say about the agent. */
export type EventKitAgentState =
  | { kind: "not installed" }
  | { kind: "not loaded" }
  | { kind: "loaded"; job: JobStatus }

export async function readEventKitAgentState(
  deps: Pick<EventKitAgentDeps, "uid" | "home" | "exec"> & {
    files: Pick<EventKitAgentDeps["files"], "exists">
  }
): Promise<EventKitAgentState> {
  const printed = await deps.exec(
    "launchctl",
    printArgs(deps.uid, EVENTKIT_AGENT_LABEL)
  )
  if (printed.code === 0)
    return { kind: "loaded", job: parsePrint(printed.stdout) }
  return deps.files.exists(eventKitAgentLayout(deps.home).plistPath)
    ? { kind: "not loaded" }
    : { kind: "not installed" }
}

/** The `stack:status` line for the agent. */
export function eventKitAgentStatusLine(state: EventKitAgentState): string {
  switch (state.kind) {
    case "not installed":
      return "eventkit helper agent: not installed (pnpm install:eventkit-helper loads it)"
    case "not loaded":
      return "eventkit helper agent: installed but not loaded; pnpm install:eventkit-helper loads it"
    case "loaded": {
      const { job } = state
      const parts = [
        job.state ?? "state unknown",
        ...(job.pid === undefined ? [] : [`pid ${job.pid}`]),
        ...(job.lastExit === undefined ? [] : [`last exit ${job.lastExit}`]),
      ]
      return `eventkit helper agent: loaded (${parts.join(", ")})`
    }
  }
}
