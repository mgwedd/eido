// `pnpm stack:dev|stack:prod|stack:stop|stack:status [--no-serve] [--background]` (#374)
// `pnpm stack:doctor [--no-serve]`, `pnpm stack:setup`, `pnpm stack:gate <cli> [args]` (#625)
//   dev     gate and core under `node --watch`, web under `next dev`; output prefixed by name
//   prod    `turbo run build`, then gate, core and `next start`, with no watchers
//   stop    stops what either mode started, foreground or background, from the pid files
//   status  each process, its port, who listens on it, and whether it answers its health check
// Start checks the ports are free, applies the serve routes on :8443 (part of start: the UI calls
// /api/gate and /api/core on its own origin), then starts gate, core and web in that order, each
// once the one before answers. `--no-serve` leaves the routes out: backends only, no working UI.
// `--background` returns once all three answer and leaves them running; stop them with stop.
//   keychain  stores the gate keychain passphrase in the login keychain, so prod's gate unlocks
//           its keychain at start (keychain-unlock.ts, macOS)
//   doctor  what is wrong and the one next step for each, in the words the app uses (doctor.ts); exit
//           1 when something stops eido. `--details` adds what was seen, `--json` prints it for a
//           program, `--fix` runs the repairs eido can make by itself. `--here` checks with this
//           checkout's code, also when another version runs.
//   setup   the part of the first setup only a terminal can do (setup.ts); safe to run again. It also
//           makes a stack.env that cannot be read usable again (`mendStackSettings`), from what eido
//           last started with; bootstrap then stops once, so the owner sees what is as it was
//   reload  starts gate, core and web again on the build they have, for a setting that changed
//   gate    runs the gate's connect, enrol-code or passkeys script with the stack's gate environment
// `pnpm stack:install`, `pnpm stack:uninstall` (#629, macOS)
//   install    writes and loads the login agent com.eido.stack (agent.ts), which runs the
//              supervisor at login and keeps it running; the supervisor starts the prod stack
//   uninstall  boots the agent out and removes its plist; the stack's processes keep running
//   boot       what the agent runs first: `prod --background`, unless a stack process already runs.
//              It puts no serve routes back that the owner took away (`routesMark`)
//   heal       what the agent runs every minute after that: it starts again whatever crashed (a pid
//              file whose process is gone; stop removes them), waiting longer after each try
// `pnpm stack:update` (infra/update, ADR 0025): after a git pull, puts this checkout's commit in
//   `<stackDir>/app/versions`, tries it, and only then changes over; going back is automatic. From
//   then on every command here runs the installed version's code (update/hand-over.ts).
//   restart    stops the installed version and starts it again on the build it has. In split mode and
//              on Windows it is what `stack:update` runs, in place: check and build while the old
//              version runs, and only then stop it and start the new one. With the login agent
//              installed it loads the agent again, so the supervisor runs the new code too and its
//              boot starts prod; without it, prod starts in the background. Split mode's daemons
//              are left alone, so there it restarts web and, unless the plane was applied from this
//              commit, says how to update it and exits 1.
// `pnpm stack:bootstrap` (#648): the whole first run as one command, safe to rerun. The script runs
//   `pnpm install` first, since this file cannot load without it. Then this installs the pinned
//   llama-server build (no model: that is a step in the app), runs setup, starts the prod stack,
//   registers the login agent (macOS) and ends with one line: the address to open on the phone and
//   the code to type there. Once a passkey exists it issues no code. The rest is in the app.
// Split mode (#779): `EIDO_STACK_PLANE=split` in stack.env, for a host where the plane split (#70,
// infra/plane-split.md) runs the gate and core as LaunchDaemons. The stack then starts web alone;
// status and doctor report the plane's gate, core and parser daemons, and stop leaves them running.
// `gate` runs the tool as `_eidogate` through sudo (host/plane-gate.ts) and `setup` writes settings
// only and creates no keychain (#795). `bootstrap` installs and starts a stack under the owner's own
// account, so it refuses there.
// Every command first loads stack.env (settings.ts); a variable set in the environment wins.
// Start runs doctor's blocking checks before anything else and stops on a failure.
import {
  agentBootoutArgs,
  agentBootstrapArgs,
  agentEnv,
  agentLayout,
  agentPrintArgs,
  agentState,
  agentStatusLine,
  agentTarget,
  buildAgentPlist,
  type AgentState,
} from "./agent.ts"
import type { Fact, GateEnrolmentCode } from "@eido/schemas"

import { planeGateCommand } from "../host/plane-gate.ts"
import { DEFAULT_FIRST_ID, planeLayout } from "../host/plane.ts"
import { main as serveRoutes, readServeProblems } from "../tailscale/cli.ts"
import type { Fetch } from "../tailscale/measure.ts"
import { parseDnsName, parseEdgeConfig } from "../tailscale/serve-routes.ts"
import {
  buildStackConfig,
  logFilePath,
  pathsFor,
  pidFilePath,
  planeOf,
  runFilePath,
  type Env,
  type Mode,
  type Platform,
  type ProcessName,
  type ProcessSpec,
  type RunFile,
  type StackConfig,
  stackDirOf,
  loginReaderBinary,
} from "./config.ts"
import {
  blockingLines,
  diagnose,
  reportJson,
  reportLines,
  type Diagnosis,
  type Heard,
} from "./doctor.ts"
import { hostFacts } from "./facts/index.ts"
import { loginAgentFact, PORT_VARIABLES, processesFact } from "./facts/mac.ts"
import { bounded, type HostFiles, type HostProbe } from "./facts/probe.ts"
import {
  healBackoffMs,
  HEAL_STEADY_MS,
  parseHealState,
  type HealState,
} from "./heal-state.ts"
import {
  describePlaneDaemon,
  planeDaemon,
  planeHealth,
  PLANE_DAEMONS,
} from "./plane-status.ts"
import {
  busyPorts,
  describeListeners,
  listenersOn,
  type Exec,
} from "./ports.ts"
import {
  processControl,
  tailscaleBin,
  type ProcessControl,
} from "./process-control.ts"
import { parseTried, putBackTried } from "./setting-trying.ts"
import {
  applyStackSettings,
  canMend,
  keepStartedSettings,
  mendStackSettings,
  readStackSettings,
  SettingsError,
  settingsToLook,
  stackSettingsPath,
  type FileStat,
  type StackSettings,
} from "./settings.ts"
import { startRelayAgent } from "./relay-agent.ts"
import { repair, RepairRefused, startModel, type Repairs } from "./repairs.ts"
import { runSetup, type SetupDeps } from "./setup.ts"
import { addRepaired, type SetupFileDeps } from "./setup-file.ts"
import { awakeClock } from "../update/awake.ts"
import type { Turn } from "../update/journal.ts"
import { stableRoot, versionOf } from "../update/layout.ts"
import {
  answers,
  healthProblem,
  POLL_MS,
  parsePidRecord,
  recordRuns,
  startInOrder,
  stopRecord,
  waitReady,
  type Clock,
  type Launched,
  type PidRecord,
  type Probe,
  type Signal,
  type Started,
  type StopDeps,
} from "./supervise.ts"
import {
  eventKitAgentStatusLine,
  readEventKitAgentState,
} from "./eventkit-helper-agent.ts"
import { storePassphrase, withKeychainUnlock } from "./keychain-unlock.ts"
import type { WebBuild } from "./web-build.ts"

export type LaunchOptions = {
  logFile: string
  /** Detached with output to the log only; the stack outlives this command. */
  background: boolean
  /** Also print each output line to the terminal, prefixed by the process name. */
  prefixOutput: boolean
}

export type Files = {
  exists: (path: string) => boolean
  read: (path: string) => string | undefined
  write: (path: string, text: string) => void
  remove: (path: string) => void
  /** mkdir -p, then chmod 700. */
  ensurePrivateDir: (path: string) => void
  /** lstat: undefined when nothing is at the path. */
  stat: (path: string) => FileStat | undefined
  setMode: (path: string, mode: number) => void
  list: HostFiles["list"]
  modifiedAt: HostFiles["modifiedAt"]
  rename: (from: string, to: string) => void
  /** Replaces the file atomically at mode 0600. */
  replace: (path: string, text: string) => void
}

export type Deps = {
  platform: Platform
  env: Env
  home: string
  repoRoot: string
  nodePath: string
  /** The user id launchd's gui domain is named by; undefined where there is none (Windows). */
  uid: number | undefined
  exec: Exec
  /** `pnpm turbo run build` from the repo root with output to the terminal; its exit code. */
  build: () => Promise<number>
  /** Copies the built web app to where prod serves it (web-build.ts). */
  webBuild: WebBuild
  /** This code is an installed version that is built already, so a start builds nothing. */
  prebuilt: () => boolean
  /** Whether an update lets eido start now (update/journal.ts). */
  updateTurn: () => Turn
  /** An update runs or was cut off. */
  updating: () => boolean
  /** An update is past making the new version ready: it stops and starts eido itself. */
  replacing: () => boolean
  launch: (spec: ProcessSpec, options: LaunchOptions) => Launched
  fetch: Fetch
  clock: Clock
  control?: ProcessControl
  signalGroup: (pid: number, signal: Signal) => void
  groupAlive: (pid: number) => boolean
  /** When this machine last started (epoch ms). */
  bootedAt: () => number
  files: Files
  /** Calls `handler` once on SIGINT, SIGTERM or SIGHUP. */
  onStopSignal: (handler: () => void) => void
  /** `process.version`. */
  nodeVersion: string
  /** SHA-256 of a file, lowercase hex. */
  sha256: (path: string) => Promise<string>
  /** Asks the Messages reader's socket for its `doctor` answer (#1147). */
  readerDoctor: HostProbe["readerDoctor"]
  freeBytes: HostProbe["freeBytes"]
  update: HostProbe["update"]
  /** Removes versions of eido that nothing needs any more; whether there were any (infra/update). */
  cleanVersions: () => Promise<boolean>
  greeting: HostProbe["greeting"]
  helperSource: HostProbe["helperSource"]
  /** Over the gate's control socket: what the gate and core know of themselves. */
  gateFacts: (socketPath: string) => Promise<readonly Fact[] | undefined>
  /** The same way: a single-use code for enrolling a phone. */
  enrolmentCode: (socketPath: string) => Promise<GateEnrolmentCode | undefined>
  interactive: SetupDeps["interactive"]
  out: (line: string) => void
  err: (line: string) => void
}

const USAGE =
  "usage: stack dev|prod|stop|status [--no-serve] [--background] | doctor [--details] [--json] [--fix] [--here] [--no-serve] | setup | keychain | bootstrap | install | uninstall | boot | heal | restart | reload | update [--older] | gate assistant-link|connect|enrol-code|passkeys [args]"

export const GATE_SCRIPTS = [
  "assistant-link",
  "connect",
  "enrol-code",
  "passkeys",
] as const
type GateScript = (typeof GATE_SCRIPTS)[number]
const isGateScript = (value: string | undefined): value is GateScript =>
  GATE_SCRIPTS.some((script) => script === value)

type Flags = {
  serve: boolean
  background: boolean
  /** Nobody asked for this start, so it opens no address the owner closed. */
  alone?: true
}

/** What `doctor` takes besides `--no-serve`. */
type DoctorFlags = { details: boolean; json: boolean; fix: boolean }

export type Parsed =
  | {
      command:
        | "dev"
        | "prod"
        | "stop"
        | "status"
        | "setup"
        | "keychain"
        | "bootstrap"
        | "install"
        | "uninstall"
        | "boot"
        | "heal"
        | "restart"
        | "reload"
      flags: Flags
    }
  | { command: "doctor"; serve: boolean; flags: DoctorFlags }
  | { command: "gate"; script: GateScript; args: string[] }

function parseDoctor(args: readonly string[]): Parsed | undefined {
  const known = ["--no-serve", "--details", "--json", "--fix", "--here"]
  if (args.some((arg) => !known.includes(arg))) return undefined
  return {
    command: "doctor",
    serve: !args.includes("--no-serve"),
    flags: {
      details: args.includes("--details"),
      json: args.includes("--json"),
      fix: args.includes("--fix"),
    },
  }
}

export function parseArgs(argv: readonly string[]): Parsed | undefined {
  const [command, ...rest] = argv
  if (command === "gate") {
    const [script, ...args] = rest
    return isGateScript(script) ? { command, script, args } : undefined
  }
  if (
    command === "setup" ||
    command === "keychain" ||
    command === "bootstrap" ||
    command === "install" ||
    command === "uninstall" ||
    command === "boot" ||
    command === "heal" ||
    command === "restart" ||
    command === "reload"
  )
    return rest.length === 0
      ? { command, flags: { serve: true, background: false } }
      : undefined
  if (command === "doctor") return parseDoctor(rest)
  if (
    command !== "dev" &&
    command !== "prod" &&
    command !== "stop" &&
    command !== "status"
  )
    return undefined
  const flags: Flags = { serve: true, background: false }
  for (const arg of rest) {
    if (arg === "--no-serve") flags.serve = false
    else if (
      arg === "--background" &&
      (command === "dev" || command === "prod")
    )
      flags.background = true
    else return undefined
  }
  return { command, flags }
}

const pidFile = pidFilePath
const logFile = logFilePath

function probeWith(fetch: Fetch): Probe {
  return async (url) => {
    try {
      return (await fetch(url)).status
    } catch {
      return undefined
    }
  }
}

export async function argsOf(
  exec: Exec,
  pid: number,
  platform: Platform = "linux"
): Promise<string | undefined> {
  return processControl(platform, exec).argsOf(pid)
}

async function tailscaleHost(deps: Deps): Promise<string> {
  const bin = tailscaleBin(deps.platform)
  const run = await deps.exec(bin, ["status", "--json"])
  if (run.code !== 0)
    throw new Error(
      `${bin} status --json failed: ${run.stderr.trim() || `exit ${run.code}`}. Is Tailscale running? Use --no-serve for backends only.`
    )
  return parseDnsName(run.stdout)
}

/** The tailnet host: EIDO_TAILNET_HOST, else Self.DNSName from tailscale when serving, else localhost. */
export async function resolveHost(deps: Deps, serve: boolean): Promise<string> {
  const fromEnv = deps.env["EIDO_TAILNET_HOST"]
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  return serve ? await tailscaleHost(deps) : "localhost"
}

/**
 * Whether the owner wants eido's serve routes: `on` once a start or a repair put them in place, `off`
 * after a start with `--no-serve`, undefined on an install that has said neither yet, or has moved
 * eido to another port since. Nothing that runs unasked puts routes back: `off` is a choice, and
 * routes that were `on` and are gone were taken away. `pnpm stack:prod`, the button and
 * `stack:doctor --fix` do.
 */
function routesMark(deps: Deps): "on" | "off" | undefined {
  const config = configFor(deps, "prod", "localhost")
  switch (deps.files.read(runFilePath(config, "serve-routes"))?.trim()) {
    case "off":
      return "off"
    case `on ${config.edgePort}`:
      return "on"
    default:
      return undefined
  }
}

function markRoutes(deps: Deps, mark: "on" | "off"): void {
  const config = configFor(deps, "prod", "localhost")
  deps.files.ensurePrivateDir(config.runDir)
  const text = mark === "on" ? `on ${config.edgePort}` : mark
  remember(deps, config, "serve-routes", text)
}

/** The host for parts that are started again: the tailnet's, unless eido was started without it. */
export const hostNow = (deps: Deps): Promise<string> =>
  resolveHost(deps, routesMark(deps) !== "off")

export function configFor(
  deps: Deps,
  mode: Mode,
  tailnetHost: string
): StackConfig {
  const reader = loginReaderBinary(
    stackDirOf(deps.platform, deps.env, deps.home)
  )
  return buildStackConfig({
    mode,
    platform: deps.platform,
    env: deps.env,
    home: deps.home,
    repoRoot: deps.repoRoot,
    nodePath: deps.nodePath,
    tailnetHost,
    plane: planeOf(deps.env),
    ...(deps.uid !== undefined && deps.files.exists(reader)
      ? { messagesReaderUid: deps.uid }
      : {}),
  })
}

/** Whether `EIDO_STACK_PLANE=split` is in effect: the gate and core are the plane's daemons. */
const isSplit = (deps: Deps): boolean => planeOf(deps.env) === "split"

/** The message for `stack:bootstrap` in split mode: it installs a gate and core under the owner's own account. */
const BOOTSTRAP_REFUSAL =
  "stack:bootstrap installs and starts a gate and core under your own account, and EIDO_STACK_PLANE=split runs them as LaunchDaemons under _eidogate and _eidodata. Follow infra/plane-split.md, then run pnpm stack:setup and pnpm stack:gate enrol-code."

/** The ports a start needs free. */
export const portsOf = (
  config: StackConfig
): { name: string; port: number; variable: string }[] => [
  ...config.processes.map((spec) => ({
    name: spec.name,
    port: spec.port,
    variable: PORT_VARIABLES[spec.name],
  })),
  // The gate binds its read egress proxy when a read connector is configured (#936). Split:
  // the plane's gate holds it, and this stack starts web only.
  ...(config.egressPort === undefined || config.plane === "split"
    ? []
    : [
        {
          name: "gate egress proxy",
          port: config.egressPort,
          variable: "EIDO_GATE_EGRESS_PORT",
        },
      ]),
]

function serveDeps(deps: Deps) {
  const bin = tailscaleBin(deps.platform)
  return {
    tailscale: (args: readonly string[]) => deps.exec(bin, args),
    fetch: deps.fetch,
    out: (line: string) => deps.out(`serve | ${line}`),
    err: (line: string) => deps.err(`serve | ${line}`),
  }
}

export function readRecord(
  deps: Deps,
  config: StackConfig,
  name: ProcessName
): PidRecord | undefined {
  const text = deps.files.read(pidFile(config, name))
  return text === undefined ? undefined : parsePidRecord(text)
}

const controlOf = (deps: Deps): ProcessControl =>
  deps.control ??
  processControl(deps.platform, deps.exec, {
    signalGroup: deps.signalGroup,
    groupAlive: deps.groupAlive,
  })

/** What `stopRecord` works with on this Mac. */
export function stopDepsOf(deps: Deps): StopDeps {
  const control = controlOf(deps)
  return {
    argsOf: (pid) => control.argsOf(pid),
    control,
    bootedAt: deps.bootedAt,
    clock: deps.clock,
  }
}

/** Stops the named processes in reverse start order and removes their pid files. */
export async function stopAll(
  deps: Deps,
  config: StackConfig,
  names: readonly ProcessName[]
) {
  const stopDeps = stopDepsOf(deps)
  for (const name of [...names].reverse()) {
    const path = pidFile(config, name)
    if (!deps.files.exists(path)) continue
    const record = readRecord(deps, config, name)
    if (record === undefined) {
      deps.out(`${name}: unreadable pid file removed`)
    } else {
      const outcome = await stopRecord(record, stopDeps)
      const notes: Record<typeof outcome, string> = {
        stopped: "stopped",
        killed: "did not stop on SIGTERM; killed",
        "not running": "was not running",
        "not ours": "pid now belongs to another program; left alone",
      }
      deps.out(`${name}: ${notes[outcome]} (pid ${record.pid})`)
    }
    deps.files.remove(path)
  }
}

/** The same for the parts one start started, whoever has written another pid file meanwhile. */
export const stopStarted = (
  deps: Deps,
  config: StackConfig,
  started: readonly { name: ProcessName; pid: number }[]
): Promise<void> =>
  stopAll(
    deps,
    config,
    started
      .filter(({ name, pid }) => readRecord(deps, config, name)?.pid === pid)
      .map(({ name }) => name)
  )

/** What the checks may use, with every command bounded. */
export function hostProbe(deps: Deps): HostProbe {
  return { ...deps, exec: bounded(deps.exec), now: deps.clock.now }
}

/** What the gate and core say; undefined when the gate cannot be asked or does not answer. */
async function askGate(deps: Deps): Promise<Heard> {
  let socket: string | undefined
  try {
    const config = configFor(deps, "prod", "localhost")
    if (config.plane === "split") return "out-of-reach"
    socket = controlSocket(config)
  } catch {
    // Settings that make no config; `mac.settings` says so.
  }
  return (
    (socket === undefined ? undefined : await deps.gateFacts(socket)) ??
    "no-answer"
  )
}

/** Everything known now: the Mac's own facts, and the gate's and core's when the gate answers. */
async function look(
  deps: Deps,
  serve: boolean,
  unreadable: Error | undefined
): Promise<Diagnosis> {
  const [host, gate] = await Promise.all([
    hostFacts(hostProbe(deps), { serve, kind: "full" }, unreadable),
    askGate(deps),
  ])
  return diagnose(host, gate)
}

/** The gate's control socket; none in split mode, where only the plane's gate user can open it. */
export const controlSocket = (config: StackConfig): string | undefined =>
  config.processes.find((spec) => spec.name === "gate")?.env[
    "EIDO_GATE_CONTROL_SOCKET"
  ]

const settingsPathOf = (deps: Deps): string =>
  stackSettingsPath(deps.env, deps.home, deps.platform)

/**
 * `deps` with stack.env under the environment, for a command that only looks. When the file cannot be
 * used, `unreadable` says why, and nothing may be started with what is left of it.
 */
export function lookWithSettings(deps: Deps): {
  deps: Deps
  unreadable?: Error
} {
  const path = settingsPathOf(deps)
  const under = (settings: StackSettings): Deps => ({
    ...deps,
    env: applyStackSettings(deps.env, settings),
  })
  try {
    return { deps: under(readStackSettings(deps.files, path, deps.platform)) }
  } catch (error) {
    return {
      deps: under(settingsToLook(deps.files, path, deps.platform).settings),
      unreadable: error as Error,
    }
  }
}

/** `base` is without stack.env, which is read again for every look: a repair can have mended it. */
async function doctor(
  base: Deps,
  serve: boolean,
  flags: DoctorFlags
): Promise<number> {
  const lookNow = () => {
    const { deps, unreadable } = lookWithSettings(base)
    return look(deps, serve, unreadable)
  }
  let found = await lookNow()
  const say = flags.json ? base.err : base.out
  if (flags.fix && (await repairAll(base, found, say))) found = await lookNow()
  if (flags.json)
    base.out(JSON.stringify(reportJson(found, flags), undefined, 2))
  else for (const line of reportLines(found, flags)) base.out(line)
  return found.problems.some(({ level }) => level === "stop") ? 1 : 0
}

/** `doctor --fix`: runs each repair a problem names and says how it went; true when one ran. */
async function repairAll(
  base: Deps,
  found: Diagnosis,
  say: (line: string) => void
): Promise<boolean> {
  const wanted = new Map(
    found.problems.flatMap(({ fix, says }) =>
      fix?.kind === "repair" ? [[fix.repair, says] as const] : []
    )
  )
  if (wanted.size === 0) {
    say("Nothing here can be repaired without you.")
    return false
  }
  // The settings first: every other repair needs them.
  const order = [...wanted].sort(
    ([a], [b]) => Number(b === "mend-settings") - Number(a === "mend-settings")
  )
  for (const [name, says] of order) {
    say(`${says} Repairing...`)
    // With --json the report alone goes to stdout, so a repair's own lines go where `say` does.
    const { deps, unreadable } = lookWithSettings({ ...base, out: say })
    try {
      say(
        (await repair(repairsOf(deps, unreadable), name))
          ? "Done."
          : "It was already in order."
      )
    } catch (error) {
      say(`That did not work: ${(error as Error).message}`)
    }
  }
  return true
}

/**
 * What blocks a start, printed in the declared words with what was seen; true when there is
 * nothing. `ports` includes the ports check: start leaves it to its own, stricter one, and a
 * restart asks it here, where a port the running stack holds is fine and anyone else's is not.
 */
export async function preflight(
  deps: Deps,
  flags: Flags,
  mode: Mode,
  ports = false
): Promise<boolean> {
  const { found } = await hostFacts(hostProbe(deps), {
    serve: flags.serve,
    kind: "start",
    // Only prod's gate unlocks its own keychain (#1380).
    unlocking: mode === "prod",
  })
  const blocking = found.filter(
    ({ fact, stopsStart }) =>
      stopsStart === true && (ports || fact.check !== "mac.ports")
  )
  for (const line of blockingLines(blocking)) deps.err(line)
  return blocking.length === 0
}

/** The gate's environment as start would give it. The host only shapes WebAuthn settings, which
 *  the gate CLIs do not read, so a missing Tailscale falls back to localhost. */
async function gateSpec(deps: Deps): Promise<ProcessSpec> {
  let host: string
  try {
    host = await resolveHost(deps, true)
  } catch {
    host = "localhost"
  }
  const gate = configFor(deps, "prod", host).processes.find(
    (spec) => spec.name === "gate"
  )
  // buildStackConfig always returns gate, core and web.
  if (gate === undefined) throw new Error("no gate process in the stack config")
  return gate
}

/**
 * The node arguments of a gate script in packages/gate/package.json, which runs them as
 * `node <args>`. Running node directly needs no pnpm shell, so it works the same on Windows.
 */
export function gateScriptArgs(
  packageJson: string | undefined,
  script: GateScript
): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(packageJson ?? "")
  } catch {
    parsed = undefined
  }
  const scripts: unknown =
    typeof parsed === "object" && parsed !== null
      ? Object.entries(parsed).find(([key]) => key === "scripts")?.[1]
      : undefined
  const line: unknown =
    typeof scripts === "object" && scripts !== null
      ? Object.entries(scripts).find(([name]) => name === script)?.[1]
      : undefined
  const words = typeof line === "string" ? line.trim().split(/\s+/) : []
  if (words[0] !== "node" || words.some((word) => /["'`$&|;<>]/.test(word)))
    throw new Error(
      `packages/gate/package.json has no plain "node ..." script named ${script}`
    )
  return words.slice(1)
}

/** The plane's paths as this owner's plan lays them out. */
const ownerPlaneLayout = (deps: Deps) =>
  planeLayout({
    owner: deps.env["USER"] ?? "",
    ownerHome: deps.home,
    firstId: DEFAULT_FIRST_ID,
    env: deps.env,
  })

/**
 * A gate tool in split mode (#795): the plane's gate holds the control socket and the keychain
 * under `_eidogate`, so the tool runs as that user through sudo, which asks for the owner's
 * password in this terminal. The command is printed first. The script's arguments come from the
 * plane's app copy, the tree the gate daemon runs.
 */
async function splitGate(
  deps: Deps,
  script: GateScript,
  args: readonly string[]
): Promise<number> {
  const layout = ownerPlaneLayout(deps)
  const packageJson = deps.files.read(
    pathsFor(deps.platform).join(layout.app, "packages", "gate", "package.json")
  )
  const command = planeGateCommand({
    layout,
    node: deps.nodePath,
    scriptArgs: gateScriptArgs(packageJson, script),
    script,
    args,
  })
  deps.out(`$ ${command.line}`)
  return await deps.interactive(command.command, command.args)
}

async function gate(
  deps: Deps,
  script: GateScript,
  args: readonly string[]
): Promise<number> {
  if (isSplit(deps)) return await splitGate(deps, script, args)
  const spec = await gateSpec(deps)
  const packageJson = deps.files.read(
    pathsFor(deps.platform).join(spec.cwd, "package.json")
  )
  return await deps.interactive(
    deps.nodePath,
    [...gateScriptArgs(packageJson, script), ...args],
    { cwd: spec.cwd, env: spec.env }
  )
}

/** Writes `text` to a run file, or removes the file when there is none. */
function remember(
  deps: Deps,
  config: StackConfig,
  name: RunFile,
  text: string | undefined
): void {
  const path = runFilePath(config, name)
  if (text !== undefined) deps.files.write(path, `${text}\n`)
  else if (deps.files.exists(path)) deps.files.remove(path)
}

/** The commit of this version or checkout; undefined without git. */
async function headCommit(deps: Deps): Promise<string | undefined> {
  const version = versionOf(deps.repoRoot)
  if (version !== undefined) return version
  const run = await deps.exec("git", ["-C", deps.repoRoot, "rev-parse", "HEAD"])
  const commit = run.stdout.trim()
  return run.code === 0 && commit !== "" ? commit : undefined
}

/** Web shows the commit it runs in Settings, About: the one `launchAll` recorded. */
function withCommit(
  deps: Deps,
  config: StackConfig,
  spec: ProcessSpec
): ProcessSpec {
  const commit = deps.files.read(runFilePath(config, "running-commit"))?.trim()
  return spec.name !== "web" || commit === undefined || commit === ""
    ? spec
    : { ...spec, env: { ...spec.env, EIDO_RUNNING_COMMIT: commit } }
}

/**
 * Starts `specs` in order, each once the one before answers, with a pid file each. On a failure
 * it reports it, stops what it started and returns the failure.
 */
export async function launchInOrder(
  deps: Deps,
  config: StackConfig,
  specs: readonly ProcessSpec[],
  mode: Mode,
  background: boolean,
  wanted?: () => boolean
): Promise<{
  started: Started[]
  failure: string | undefined
  stopped?: true
}> {
  const probe = probeWith(deps.fetch)
  const named = specs.map((spec) => withCommit(deps, config, spec))
  let unnamed: number | undefined
  const { started, failure, stopped } = await startInOrder(named, {
    ...(wanted === undefined ? {} : { wanted }),
    launch: (spec) => {
      const launched = deps.launch(spec, {
        logFile: logFile(config, spec.name),
        background,
        prefixOutput: mode === "dev" && !background,
      })
      const record: PidRecord = {
        name: spec.name,
        pid: launched.pid,
        marker: spec.marker,
        mode,
        startedAt: deps.clock.now(),
      }
      // Whole or not at all: nothing would ever stop a process whose pid file cannot be read.
      unnamed = launched.pid
      deps.files.replace(
        pidFile(config, spec.name),
        `${JSON.stringify(record)}\n`
      )
      unnamed = undefined
      deps.out(
        `${spec.name}: started pid ${launched.pid}, log ${logFile(config, spec.name)}`
      )
      return launched
    },
    ready: (spec, launched) =>
      waitReady(spec, launched, {
        probe,
        clock: awakeClock(deps.clock),
        // Core reaches the gate only through its data-plane socket; a trial opens none.
        ...(spec.name === "gate" && spec.env["EIDO_TRIAL"] === undefined
          ? { alsoReady: () => deps.files.exists(config.gateSocket) }
          : {}),
      }).then((result) => {
        if (result === undefined)
          deps.out(`${spec.name}: answers on ${spec.healthUrl}`)
        return result
      }),
  })
  if (unnamed !== undefined && unnamed > 1) await controlOf(deps).kill(unnamed)
  // An update may have started its own parts meanwhile, and written its own pid files.
  const stopOwn = () =>
    stopStarted(
      deps,
      config,
      started.map(({ spec, launched }) => ({
        name: spec.name,
        pid: launched.pid,
      }))
    )
  if (stopped === true) {
    deps.out("eido was stopped meanwhile, so nothing more is started.")
    await stopOwn()
    return { started, failure: undefined, stopped }
  }
  if (failure !== undefined) {
    const last = started.at(-1)?.spec ?? specs[0]
    const says =
      last === undefined
        ? undefined
        : await healthProblem(deps.fetch, last.healthUrl)
    const reason = `${failure}${says === undefined ? "" : ` (${says})`}; see ${logFile(config, last?.name ?? "gate")}`
    deps.err(`FAIL: ${reason}`)
    await stopOwn()
    // For doctor: the pid files are gone now, as they are after a deliberate stop.
    remember(deps, config, "start-failed", reason)
  } else {
    remember(deps, config, "start-failed", undefined)
    // A trial proves nothing yet: the version it tries may never run.
    if (specs.every(({ env }) => env["EIDO_TRIAL"] === undefined))
      keepStartedSettings(deps.files, settingsPathOf(deps), deps.platform)
  }
  return { started, failure }
}

/** Whether the pid file names a live process that still carries the stack's marker. */
export async function isRunning(
  deps: Deps,
  config: StackConfig,
  name: ProcessName
): Promise<boolean> {
  const record = readRecord(deps, config, name)
  return (
    record !== undefined &&
    (await recordRuns(record, (pid) => argsOf(deps.exec, pid, deps.platform)))
  )
}

/** `turbo run build`, and the copy of the web app prod serves; true when both worked. */
async function buildProd(deps: Deps, outcome: string): Promise<boolean> {
  if (deps.prebuilt()) return true
  deps.out("$ pnpm turbo run build")
  const code = await deps.build()
  if (code !== 0) {
    deps.err(`FAIL: the build exited with code ${code}; ${outcome}.`)
    return false
  }
  deps.webBuild.stage()
  return true
}

/** Applies the serve routes for `config`; true when they are in place. */
async function applyRoutes(deps: Deps, config: StackConfig): Promise<boolean> {
  if (
    (await serveRoutes(["apply", ...config.serveFlags], serveDeps(deps))) !== 0
  )
    return false
  markRoutes(deps, "on")
  return true
}

const serveProblems = (deps: Deps, config: StackConfig) =>
  readServeProblems(
    (args) => deps.exec(tailscaleBin(deps.platform), args),
    parseEdgeConfig(config.serveFlags)
  )

/**
 * `applyRoutes` for a start nobody asked for: routes that were there and are gone were taken away, so
 * they stay away, and eido starts without them. The doctor says so, with the button.
 */
async function applyRoutesAlone(
  deps: Deps,
  config: StackConfig
): Promise<boolean> {
  if (routesMark(deps) === "on") {
    const problems = await serveProblems(deps, config)
    if (problems.some(({ kind }) => kind === "missing")) {
      deps.out(
        "eido's address was taken away at Tailscale, so it stays closed. To put it back: pnpm stack:doctor --fix"
      )
      return true
    }
  }
  return await applyRoutes(deps, config)
}

/** Starts the processes of `config` in order, on the build `buildProd` made when `mode` is prod. */
async function launchAll(
  deps: Deps,
  config: StackConfig,
  mode: Mode,
  background: boolean
): ReturnType<typeof launchInOrder> {
  for (const dir of config.privateDirs) deps.files.ensurePrivateDir(dir)
  if (mode === "prod" && !deps.prebuilt()) deps.webBuild.swap()
  remember(deps, config, "running-commit", await headCommit(deps))
  return await launchInOrder(
    deps,
    config,
    // Prod's gate unlocks its keychain from the passphrase `stack:keychain` stored (#1380). Not
    // dev's: `node --watch` restarts the gate with its stdin already read.
    mode === "prod"
      ? config.processes.map((spec) => withKeychainUnlock(spec, deps))
      : config.processes,
    mode,
    background,
    // One in the foreground is stopped where it runs.
    () => (!background || stillOwed(deps, config)()) && !heldByUpdate(deps)
  )
}

async function start(deps: Deps, mode: Mode, flags: Flags): Promise<number> {
  if (!(await preflight(deps, flags, mode))) {
    deps.err(
      "Nothing was started. Run pnpm stack:doctor for every check, or pnpm stack:setup."
    )
    return 1
  }
  const config = configFor(deps, mode, await resolveHost(deps, flags.serve))

  const busy = await busyPorts(deps.exec, portsOf(config), deps.platform)
  if (busy.length > 0) {
    const down: ProcessName[] = []
    for (const { name } of config.processes)
      if (!(await isRunning(deps, config, name))) down.push(name)
    if (down.length === 0) {
      deps.err(
        "FAIL: eido is running already. To start it again, pnpm stack:reload; to stop it, pnpm stack:stop."
      )
      return 1
    }
    for (const message of busy) deps.err(`FAIL: ${message}`)
    deps.err("Nothing was started.")
    // The ports of its own parts are not in anybody's way.
    if (down.length < config.processes.length)
      deps.err("Next: pnpm stack:doctor --fix")
    return 1
  }

  const apply = flags.alone === true ? applyRoutesAlone : applyRoutes
  if (flags.serve && !(await apply(deps, config))) {
    deps.err(
      "Nothing was started: the serve routes are not in place. Use --no-serve for backends only."
    )
    return 1
  }

  if (mode === "prod" && !(await buildProd(deps, "nothing was started"))) {
    deps.files.ensurePrivateDir(config.runDir)
    remember(deps, config, "start-failed", "the build of the web app failed")
    return 1
  }

  if (!flags.serve) markRoutes(deps, "off")
  // A start that is cut off between two parts leaves no pid file for the rest, as a stop does.
  if (flags.background) oweStart(deps)
  const { started, failure, stopped } = await launchAll(
    deps,
    config,
    mode,
    flags.background
  )
  // The owner started or replaced the stack, so a restart still owed is settled either way.
  forgetHeal(deps, config)
  if (failure !== undefined || stopped === true) return 1

  if (flags.serve) deps.out(`Open ${config.url}`)
  else
    deps.out(
      "Backends only (--no-serve): no serve routes, so the UI does not work from the tailnet origin."
    )

  if (flags.background) {
    deps.out("Running in the background. Stop with: pnpm stack:stop")
    return 0
  }
  deps.out(
    config.processes.length === 1
      ? "Press Ctrl-C to stop web. The plane's daemons are left running."
      : "Press Ctrl-C to stop all three."
  )
  return await supervise(deps, config, started)
}

/** Foreground: waits for a stop signal or for any process to exit, then stops all of them. */
async function supervise(
  deps: Deps,
  config: StackConfig,
  started: Started[]
): Promise<number> {
  const reason = await new Promise<
    { signal: true } | { name: ProcessName; code: number | null }
  >((resolve) => {
    deps.onStopSignal(() => resolve({ signal: true }))
    for (const { spec, launched } of started)
      void launched.exited.then((code) => resolve({ name: spec.name, code }))
  })
  if ("name" in reason)
    deps.err(
      `${reason.name} exited with code ${String(reason.code)}; stopping the rest`
    )
  else deps.out("Stopping...")
  await stopAll(
    deps,
    config,
    started.map((s) => s.spec.name)
  )
  return "name" in reason ? 1 : 0
}

async function stop(deps: Deps): Promise<number> {
  const config = configFor(deps, "dev", "localhost")
  // A gate or core the owner's stack started before the switch to split mode still has a pid file
  // and holds the loopback ports the plane's daemons need, so split mode stops those too.
  const names: ProcessName[] =
    config.plane === "split"
      ? ["gate", "core", "web"]
      : config.processes.map((spec) => spec.name)
  if (!names.some((name) => deps.files.exists(pidFile(config, name))))
    deps.out("No stack pid files; nothing to stop.")
  // First, so a start that is under way in another process goes no further (`stillOwed`).
  forgetHeal(deps, config)
  await stopAll(deps, config, names)
  if (deps.updating() && !deps.replacing())
    deps.out(
      "An update was being made ready. It ends without changing anything, and eido stays stopped."
    )
  forgetHeal(deps, config)
  remember(deps, config, "start-failed", undefined)
  remember(deps, config, "running-commit", undefined)
  let left = 0
  for (const spec of config.processes) {
    const listeners = await listenersOn(deps.exec, spec.port, deps.platform)
    if (listeners.length === 0) continue
    left++
    deps.out(
      `port ${spec.port} (${spec.name}) still has a listener the stack did not start: ${describeListeners(listeners)}; left alone`
    )
  }
  if (left === 0) deps.out("Nothing listens on the stack's ports.")
  if (config.plane === "split")
    deps.out(
      "Split mode: the plane's gate, core and parser (com.eido.plane.gate, com.eido.plane.core, com.eido.plane.parser) are not stopped by this command."
    )
  if ((await readAgentState(deps)).kind === "loaded")
    deps.out(
      "The login agent is loaded: it starts the stack again at the next login or supervisor restart. To stop that, pnpm stack:uninstall."
    )
  return 0
}

/** The agent's state; `unsupported` off macOS or without a user id. */
export async function readAgentState(deps: Deps): Promise<AgentState> {
  const uid = deps.platform === "darwin" ? deps.uid : undefined
  if (uid === undefined) return agentState(undefined, false)
  const printed = await deps.exec("launchctl", agentPrintArgs(uid))
  return agentState(
    printed,
    deps.files.exists(agentLayout(deps.home).plistPath)
  )
}

function agentUid(deps: Deps, command: string): number | undefined {
  const uid = deps.platform === "darwin" ? deps.uid : undefined
  if (uid === undefined)
    deps.err(
      `FAIL: stack ${command} needs launchd and is macOS only (ADR 0013)`
    )
  return uid
}

/** Writes the agent's plist (and its log directory) without loading it; launchd reads it at login. */
export function writeAgentPlist(deps: Deps): void {
  const paths = agentLayout(deps.home)
  deps.files.ensurePrivateDir(paths.logDir)
  const plist = buildAgentPlist({
    home: deps.home,
    node: deps.nodePath,
    // Never one version's own directory: the next update removes it.
    repoRoot: stableRoot(deps.repoRoot),
    env: agentEnv(deps.env),
  })
  // Whole or not at all: with half a plist nothing would start eido at the next login.
  if (deps.files.read(paths.plistPath) !== plist)
    deps.files.replace(paths.plistPath, plist)
}

/** How long install waits for launchd to finish tearing down the old job after bootout. */
export const AGENT_UNLOAD_WAIT_MS = 10_000
const AGENT_UNLOAD_POLL_MS = 250

/**
 * Boots the agent out if it is loaded, and waits until it is gone: bootstrap refuses a label that
 * is loaded, and bootout returns before launchd has finished.
 */
export async function unloadAgent(deps: Deps, uid: number): Promise<void> {
  const loaded = async () =>
    (await deps.exec("launchctl", agentPrintArgs(uid))).code === 0
  if (!(await loaded())) return
  await deps.exec("launchctl", agentBootoutArgs(uid))
  const deadline = deps.clock.now() + AGENT_UNLOAD_WAIT_MS
  while ((await loaded()) && deps.clock.now() < deadline)
    await deps.clock.sleep(AGENT_UNLOAD_POLL_MS)
}
/** Bootstrap tries, a second apart: launchd can refuse one (error 5) just after an unload. */
const BOOTSTRAP_TRIES = 3

export async function installAgent(deps: Deps): Promise<number> {
  const uid = agentUid(deps, "install")
  if (uid === undefined) return 1
  const paths = agentLayout(deps.home)
  await unloadAgent(deps, uid)
  writeAgentPlist(deps)
  let run = await deps.exec(
    "launchctl",
    agentBootstrapArgs(uid, paths.plistPath)
  )
  for (let tries = 1; run.code !== 0 && tries < BOOTSTRAP_TRIES; tries++) {
    await deps.clock.sleep(1000)
    run = await deps.exec("launchctl", agentBootstrapArgs(uid, paths.plistPath))
  }
  if (run.code !== 0) {
    deps.err(
      `FAIL: launchctl bootstrap: ${run.stderr.trim() || `exit ${run.code}`}`
    )
    return 1
  }
  deps.out(`ok: ${agentTarget(uid)} loaded from ${paths.plistPath}`)
  deps.out(
    "It runs the stack supervisor now and at every login, and the supervisor starts the prod stack."
  )
  deps.out(`logs: ${paths.outLog} and ${paths.errLog}`)
  return 0
}

async function uninstall(deps: Deps): Promise<number> {
  const uid = agentUid(deps, "uninstall")
  if (uid === undefined) return 1
  const paths = agentLayout(deps.home)
  if ((await deps.exec("launchctl", agentPrintArgs(uid))).code === 0) {
    const run = await deps.exec("launchctl", agentBootoutArgs(uid))
    if (run.code !== 0) {
      deps.err(
        `FAIL: launchctl bootout: ${run.stderr.trim() || `exit ${run.code}`}`
      )
      return 1
    }
  }
  if (deps.files.exists(paths.plistPath)) deps.files.remove(paths.plistPath)
  deps.out(`ok: ${agentTarget(uid)} is not loaded and its plist is gone`)
  deps.out(
    "The stack's processes keep running; stop them with pnpm stack:stop."
  )
  return 0
}

/**
 * The agent's first step: start prod in the background, unless any stack process runs. `asked` is
 * a person who runs the first setup again: a start that was cut off is made again now, which the
 * agent leaves to `heal`.
 */
async function boot(deps: Deps, asked = false): Promise<number> {
  const config = configFor(deps, "prod", "localhost")
  const running = await runningNames(deps, config)
  if (
    asked &&
    running.length > 0 &&
    running.length < config.processes.length &&
    readHeal(deps, config)?.pending === true
  ) {
    deps.out("An earlier start did not finish. Starting eido again.")
    await stopAll(
      deps,
      config,
      config.processes.map((spec) => spec.name)
    )
  } else if (running.length > 0) {
    deps.out(
      `boot: ${running.join(", ")} already running; the stack is left as it is`
    )
    return 0
  }
  return await start(
    deps,
    "prod",
    asked
      ? { serve: true, background: true }
      : { serve: routesMark(deps) !== "off", background: true, alone: true }
  )
}

/** How long restart waits for the agent's boot, which checks and builds before it starts anything. */
export const AGENT_BOOT_WAIT_MS = 5 * 60_000

/** The processes of `config` that run now. */
async function runningNames(
  deps: Deps,
  config: StackConfig
): Promise<ProcessName[]> {
  const running: ProcessName[] = []
  for (const { name } of config.processes)
    if (await isRunning(deps, config, name)) running.push(name)
  return running
}

const verb = (names: readonly ProcessName[]) =>
  names.length === 1 ? "does" : "do"

/** After a new version that passed its checks failed to come up: what is down, why, and what to run. */
async function reportDown(
  deps: Deps,
  config: StackConfig,
  why: string | undefined
): Promise<void> {
  const probe = probeWith(deps.fetch)
  const up: ProcessName[] = []
  const down: ProcessName[] = []
  for (const spec of config.processes)
    (answers(await probe(spec.healthUrl)) ? up : down).push(spec.name)
  if (why !== undefined) deps.err(why)
  deps.err(
    `eido is down: ${down.join(", ")} ${verb(down)} not answer${up.length === 0 ? "" : ` (${up.join(", ")} ${verb(up)})`}.`
  )
  deps.err("Run pnpm stack:doctor to see what to fix.")
}

/**
 * Waits until every process the login agent's boot starts answers; the loaded job is not that.
 * Stops waiting as soon as launchd reports that the job has exited: its boot failed, and launchd
 * runs it again after the throttle. `logged` is how much the agent's error log held before.
 */
async function waitForAgentBoot(deps: Deps, logged: number): Promise<number> {
  const probe = probeWith(deps.fetch)
  const config = configFor(deps, "prod", "localhost")
  const { outLog, errLog } = agentLayout(deps.home)
  const deadline = deps.clock.now() + AGENT_BOOT_WAIT_MS
  deps.out("Starting the new version; this can take a minute.")
  for (const spec of config.processes) {
    while (!answers(await probe(spec.healthUrl))) {
      const agent = await readAgentState(deps)
      // A job launchd has just loaded has no exit code yet: "(never exited)".
      if (
        agent.kind === "loaded" &&
        agent.job.pid === undefined &&
        /^\d/.test(agent.job.lastExit ?? "")
      ) {
        const why = (deps.files.read(errLog) ?? "")
          .slice(logged)
          .split("\n")
          .find((line) => line.startsWith("FAIL"))
        await reportDown(
          deps,
          config,
          why ?? `FAIL: the login agent stopped; see ${errLog} and ${outLog}`
        )
        deps.err("The login agent keeps trying to start it.")
        return 1
      }
      if (deps.clock.now() >= deadline) {
        await reportDown(
          deps,
          config,
          `FAIL: ${spec.name} did not answer within ${AGENT_BOOT_WAIT_MS / 60_000} minutes; see ${errLog} and ${outLog}`
        )
        return 1
      }
      await deps.clock.sleep(POLL_MS)
    }
    deps.out(`${spec.name}: answers on ${spec.healthUrl}`)
  }
  return 0
}

/**
 * Everything a replacement of the running stack can fail at before anything is stopped: the
 * checks, the build and its copy, and the serve routes, when the owner wants them. The config to
 * start, or undefined once the failure is printed. Nothing that runs is touched either way.
 */
async function prepareReplacement(
  deps: Deps
): Promise<StackConfig | undefined> {
  const serve = routesMark(deps) !== "off"
  try {
    if (!(await preflight(deps, { serve, background: true }, "prod", true)))
      return undefined
    const config = configFor(deps, "prod", await resolveHost(deps, serve))
    if (!(await buildProd(deps, "nothing was replaced"))) return undefined
    return !serve || (await applyRoutesAlone(deps, config)) ? config : undefined
  } catch (error) {
    deps.err(`FAIL: ${(error as Error).message}`)
    return undefined
  }
}

/** What split mode's `stack:update` ends with: the plane is updated only by its own plan. */
const PLANE_NOT_UPDATED =
  "NOT updated: the plane's gate and core (com.eido.plane.*) still run their installed code. Update them from this checkout: node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan > ~/eido-plane.sh, read it, then sudo sh ~/eido-plane.sh (infra/plane-split.md, Update)."

/** Whether the plane was last applied from the commit this checkout is at (`.plane-commit`). */
async function planeIsCurrent(deps: Deps): Promise<boolean> {
  const applied = deps.files.read(ownerPlaneLayout(deps).commitFile)?.trim()
  const head = await headCommit(deps)
  return head !== undefined && applied === head
}

/**
 * `stack:update`'s last step, once `pnpm install` has run: check and build the new version while
 * the old one keeps running, then stop the old one and start the new one. With the login agent's
 * plist in place, the agent is loaded again (installAgent), so the supervisor itself runs the new
 * code and its boot starts prod; this waits until that stack answers, so a command run next finds
 * the gate up. Otherwise prod starts in the background. In split mode the plane's daemons keep
 * running the code they were installed with, which this command cannot change (it takes sudo), so
 * unless they were applied from this commit it says so and exits 1.
 */
async function restart(deps: Deps): Promise<number> {
  const running = await runningNames(deps, configFor(deps, "prod", "localhost"))
  const config = await prepareReplacement(deps)
  if (config === undefined) {
    deps.err(
      `${running.length === 0 ? "Nothing was running, and nothing was started." : `Kept the version that was running (${running.join(", ")}).`} Fix that, then run pnpm stack:update again.`
    )
    return 1
  }
  await stop(deps)
  const started = await startReplacement(deps, config)
  if (!isSplit(deps)) return started
  if (await planeIsCurrent(deps)) return started
  deps.err(PLANE_NOT_UPDATED)
  return started === 0 ? 1 : started
}

/** The second half of `restart`, with the old version stopped and the new one built. */
async function startReplacement(
  deps: Deps,
  config: StackConfig
): Promise<number> {
  const { plistPath, errLog } = agentLayout(deps.home)
  const agentInstalled =
    deps.platform === "darwin" && deps.files.exists(plistPath)
  if (agentInstalled) {
    const logged = deps.files.read(errLog)?.length ?? 0
    if ((await installAgent(deps)) === 0)
      return await waitForAgentBoot(deps, logged)
    deps.err(
      "Starting eido without the login agent, so it will not start at login or after a crash until pnpm stack:install works."
    )
  }
  oweStart(deps)
  const { failure } = await launchAll(deps, config, "prod", true)
  forgetHeal(deps, config)
  if (failure !== undefined) {
    await reportDown(deps, config, undefined)
    return 1
  }
  deps.out(`Open ${config.url}`)
  return agentInstalled ? 1 : 0
}

/** How long `heal` waits before it looks again, so a `stack:stop` under way is not taken for a crash. */
export const HEAL_CONFIRM_MS = 15_000

const healPath = (config: StackConfig): string =>
  runFilePath(config, "heal.json")

function readHeal(deps: Deps, config: StackConfig): HealState | undefined {
  const text = deps.files.read(healPath(config))
  return text === undefined ? undefined : parseHealState(text)
}

const writeHeal = (deps: Deps, config: StackConfig, state: HealState): void =>
  remember(deps, config, "heal.json", JSON.stringify(state))

const forgetHeal = (deps: Deps, config: StackConfig): void =>
  remember(deps, config, "heal.json", undefined)

/**
 * Whether the start that is under way is still wanted. While one runs, `heal.json` is there, and
 * `stack:stop` removes it.
 */
const stillOwed = (deps: Deps, config: StackConfig) => (): boolean =>
  deps.files.exists(healPath(config))

/**
 * Whether an update has come between since a start was allowed: it may have the databases copied,
 * migrated or put back right now, and it starts eido itself.
 */
const heldByUpdate = (deps: Deps): boolean => deps.updateTurn() === "wait"

/** What `heal` finds: what runs, what crashed, and what it remembers of earlier tries. */
type HealFinding = {
  running: ProcessName[]
  crashed: ProcessName[]
  state: HealState | undefined
  /** Something crashed, or an earlier try failed and the stack is still not all up. */
  due: boolean
}

async function lookForCrash(
  deps: Deps,
  config: StackConfig
): Promise<HealFinding> {
  const running = await runningNames(deps, config)
  const crashed = config.processes
    .map((spec) => spec.name)
    .filter(
      (name) =>
        !running.includes(name) && readRecord(deps, config, name) !== undefined
    )
  const state = readHeal(deps, config)
  return {
    running,
    crashed,
    state,
    due:
      crashed.length > 0 ||
      (state?.pending === true && running.length < config.processes.length),
  }
}

/**
 * Stops the named processes and starts them again on the build they have, with the settings as they
 * are now. Resolves with why they did not come up; undefined when they did, or when `stack:stop` ran
 * meanwhile, after which nothing is started.
 * A core that was pulled newer than the gate does not come up: its health check says so.
 */
export async function restartParts(
  deps: Deps,
  names: readonly ProcessName[]
): Promise<string | undefined> {
  const base = configFor(deps, "prod", "localhost")
  const mode =
    readRecord(deps, base, "gate")?.mode ??
    readRecord(deps, base, "web")?.mode ??
    "prod"
  const config = configFor(deps, mode, await hostNow(deps))
  const wanted = stillOwed(deps, config)
  // Whoever owes the start already decides what becomes of it.
  const mine = !wanted()
  if (mine) oweStart(deps)
  await stopAll(deps, config, names)
  const specs = config.processes
    .filter((spec) => names.includes(spec.name))
    .map((spec) => (mode === "prod" ? withKeychainUnlock(spec, deps) : spec))
  for (const dir of config.privateDirs) deps.files.ensurePrivateDir(dir)
  const { failure } = await launchInOrder(
    deps,
    config,
    specs,
    mode,
    true,
    () => wanted() && !heldByUpdate(deps)
  )
  if (mine) forgetHeal(deps, config)
  return failure
}

/**
 * Leaves a start owed, so `heal` tries it again: when a process could not be brought back, and while
 * a start runs that may be cut off. A start has all three parts running before `heal` would look.
 */
export function oweStart(deps: Deps): void {
  const config = configFor(deps, "prod", "localhost")
  deps.files.ensurePrivateDir(config.runDir)
  writeHeal(deps, config, {
    attempts: 1,
    at: deps.clock.now(),
    pending: true,
  })
}

/** Nothing is owed any more: what was started runs. */
export const settleStart = (deps: Deps): void =>
  forgetHeal(deps, configFor(deps, "prod", "localhost"))

/** Whether a start is owed; no once `stack:stop` ran. */
export const owesStart = (deps: Deps): boolean =>
  stillOwed(deps, configFor(deps, "prod", "localhost"))()

/** `stack reload`: every part that runs, started again on the build it has. */
async function reload(deps: Deps): Promise<number> {
  const running = await runningNames(deps, configFor(deps, "prod", "localhost"))
  if (running.length === 0) {
    deps.out("eido is stopped; it reads its settings when it starts.")
    return 0
  }
  const failure = await restartParts(deps, running)
  if (failure === undefined) return 0
  oweStart(deps)
  return 1
}

/** Starts core when it does not run; false when it already did. Core cannot run without the gate. */
export async function startCore(deps: Deps): Promise<boolean> {
  return (await isRunning(deps, configFor(deps, "dev", "localhost"), "core"))
    ? false
    : await launchCore(deps)
}

/** Starts core again also while it runs: it can hang, or stop taking in what it reads. */
async function restartCore(deps: Deps): Promise<boolean> {
  const ran = await isRunning(deps, configFor(deps, "dev", "localhost"), "core")
  try {
    return await launchCore(deps)
  } catch (error) {
    // It ran before, so the minute's round brings it back.
    if (ran && !(error instanceof RepairRefused)) oweStart(deps)
    throw error
  }
}

async function launchCore(deps: Deps): Promise<boolean> {
  if (!(await isRunning(deps, configFor(deps, "dev", "localhost"), "gate")))
    throw new RepairRefused("stack_not_running", "the gate is not running")
  const failure = await restartParts(deps, ["core"])
  if (failure !== undefined) throw new Error(failure)
  return true
}

/** Puts eido's own serve routes back when one is gone; anything else on its port is left alone. */
async function putRoutesBack(deps: Deps): Promise<boolean> {
  const config = configFor(deps, "prod", await resolveHost(deps, true))
  const problems = await serveProblems(deps, config)
  const closed = routesMark(deps) === "off"
  if (problems.length === 0 && !closed) return false
  if (problems.some(({ kind }) => kind === "foreign" || kind === "funnel"))
    throw new Error(problems.map(({ message }) => message).join("; "))
  if (!(await applyRoutes(deps, config)))
    throw new Error("the routes are not in place; see the lines above")
  // Started without an address, the parts turn away whoever comes in by it.
  if (closed) {
    const failure = await restartParts(deps, await runningNames(deps, config))
    if (failure !== undefined) throw new Error(failure)
  }
  return true
}

/** Whether the owner stopped eido: no process left a pid file, and no start is owed. */
export function isStopped(deps: Deps): boolean {
  const config = configFor(deps, "prod", "localhost")
  return (
    config.processes.every(
      ({ name }) => readRecord(deps, config, name) === undefined
    ) && readHeal(deps, config)?.pending !== true
  )
}

/** The repairs (repairs.ts) as this Mac makes them; `unreadable` as `lookWithSettings` says it. */
export const repairsOf = (deps: Deps, unreadable?: Error): Repairs => ({
  updating: deps.updating,
  unreadable: () => unreadable,
  stopped: () => isStopped(deps),
  run: {
    "start-again": async () => {
      const healed = await heal(deps, true)
      if (healed === "failed") throw new Error("it did not start; see its log")
      return healed === "started"
    },
    "start-core": () => startCore(deps),
    "restart-core": () => restartCore(deps),
    "start-model": () => startModel(deps),
    "apply-routes": () => putRoutesBack(deps),
    "start-relay-agent": () =>
      startRelayAgent(deps, deps.env["EIDO_ASSISTANT_RELAY_URL"]),
    "clean-old-versions": deps.cleanVersions,
    "mend-settings": () =>
      Promise.resolve(
        mendStackSettings(deps, settingsPathOf(deps)).changed !== "nothing"
      ),
  },
  file: setupFileDeps(deps),
})

/** Where `setup.json` is read and written. */
export const setupFileDeps = (deps: Deps): SetupFileDeps => ({
  ...deps,
  now: deps.clock.now,
  log: deps.out,
})

/** Checks and builds beside what still runs, then stops that and starts all three. */
async function replaceAll(deps: Deps): Promise<boolean> {
  const config = await prepareReplacement(deps)
  if (config === undefined) return false
  // `stack:stop` can have run during the build; it removes this file.
  if (!deps.files.exists(healPath(config))) return true
  await stopAll(
    deps,
    config,
    config.processes.map((spec) => spec.name)
  )
  return (await launchAll(deps, config, "prod", true)).failure === undefined
}

/**
 * What the login agent runs every minute after `boot` (supervisor-main.ts). A pid file whose
 * process is gone is a crash: every deliberate stop, `stack:stop` and a part turned off in the
 * health card, removes the pid file. Then it starts what crashed again. A try that fails is owed
 * (`heal.json`) and made again, after a wait that grows with each try. Tries are counted until the
 * stack has stayed up for `HEAL_STEADY_MS`, so a process that keeps crashing soon after it starts
 * waits longer each time too. Split mode's daemons are launchd's to restart. `asked` is a person
 * who pressed the button: it is tried now, whatever the wait.
 */
async function heal(
  deps: Deps,
  asked = false
): Promise<"nothing" | "started" | "failed"> {
  if (isSplit(deps)) return "nothing"
  // The update stops and starts the same processes, and says itself how it ended.
  if (deps.updating()) return "nothing"
  const config = configFor(deps, "prod", "localhost")
  const first = await lookForCrash(deps, config)
  const since = deps.clock.now() - (first.state?.at ?? 0)
  if (!first.due) {
    if (first.state !== undefined && since >= HEAL_STEADY_MS)
      forgetHeal(deps, config)
    return "nothing"
  }
  if (
    !asked &&
    first.state !== undefined &&
    since < healBackoffMs(first.state.attempts)
  )
    return "nothing"
  if (!asked) await deps.clock.sleep(HEAL_CONFIRM_MS)
  const found = await lookForCrash(deps, config)
  if (!found.due || deps.updating()) return "nothing"
  const attempts = (found.state?.attempts ?? 0) + 1
  const record = (pending: boolean) =>
    writeHeal(deps, config, { attempts, at: deps.clock.now(), pending })
  record(true)
  const { crashed, running } = found
  deps.out(
    crashed.length === 0
      ? `heal: eido is still down after a failed start; trying again (try ${attempts})`
      : `heal: ${crashed.join(", ")} stopped unexpectedly${running.length === 0 ? "" : ` while ${running.join(", ")} ran`}; starting again (try ${attempts})`
  )
  let worked = false
  try {
    worked =
      running.includes("gate") && found.state?.pending !== true
        ? (await restartParts(deps, crashed)) === undefined
        : await replaceAll(deps)
  } catch (error) {
    deps.err(`FAIL: ${(error as Error).message}`)
  }
  // Gone when `stack:stop` ran meanwhile: then nothing is owed.
  if (!stillOwed(deps, config)()) return "nothing"
  record(!worked)
  if (worked) return "started"
  deps.err(
    `heal: that did not work; trying again in ${healBackoffMs(attempts) / 60_000} min`
  )
  return "failed"
}

async function status(deps: Deps, flags: Flags): Promise<number> {
  const config = configFor(deps, "dev", await resolveHost(deps, flags.serve))
  const probe = probeWith(deps.fetch)
  let healthy = 0
  let expected = config.processes.length
  if (config.plane === "split") {
    expected += PLANE_DAEMONS.length
    for (const name of PLANE_DAEMONS) {
      const daemon = await planeDaemon(name, {
        exec: deps.exec,
        exists: deps.files.exists,
      })
      if (name === "parser") {
        // The broker has no health URL: launchd's state is all there is to report.
        if (daemon.state === "running") healthy++
        deps.out(`${name}: ${describePlaneDaemon(name, daemon)}`)
        continue
      }
      const code =
        daemon.state === "running"
          ? await planeHealth(name, config, deps.fetch)
          : undefined
      if (answers(code)) healthy++
      const health =
        code === undefined
          ? "no answer"
          : answers(code)
            ? `answers ${code}`
            : `fails ${code}`
      deps.out(
        `${name}: ${describePlaneDaemon(name, daemon)}; 127.0.0.1:${config.ports[name]} health ${health}`
      )
    }
  }
  for (const spec of config.processes) {
    const record = readRecord(deps, config, spec.name)
    const running = await isRunning(deps, config, spec.name)
    const state =
      record === undefined
        ? "not started by the stack"
        : running
          ? `running (pid ${record.pid}, ${record.mode})`
          : `stale pid file (pid ${record.pid} is gone)`
    const listeners = await listenersOn(deps.exec, spec.port, deps.platform)
    const listening =
      listeners.length === 0
        ? "nothing listening"
        : `listener ${describeListeners(listeners)}`
    const code = await probe(spec.healthUrl)
    if (answers(code)) healthy++
    const health =
      code === undefined
        ? "no answer"
        : answers(code)
          ? `answers ${code}`
          : `fails ${code}`
    deps.out(
      `${spec.name}: ${state}; 127.0.0.1:${spec.port} ${listening}; health ${health}`
    )
  }
  let serveCode = 0
  if (flags.serve) {
    serveCode = await serveRoutes(
      ["check", ...config.serveFlags],
      serveDeps(deps)
    )
    deps.out(`url: ${config.url}`)
  }
  deps.out(agentStatusLine(await readAgentState(deps)))
  // The Helper's own LaunchAgent (#1263), once the stack points the gate at its socket.
  const gateSpec = config.processes.find((spec) => spec.name === "gate")
  if (
    deps.uid !== undefined &&
    gateSpec?.env["EIDO_EVENTKIT_HELPER_SOCKET"] !== undefined
  )
    deps.out(
      eventKitAgentStatusLine(
        await readEventKitAgentState({ ...deps, uid: deps.uid })
      )
    )
  if (healthy === expected && serveCode === 0) return 0
  // A stack that was only stopped needs starting; anything else, doctor names with its fix.
  const { fact } = await processesFact(hostProbe(deps), config, true)
  deps.out(
    `Next: ${fact.code === "stopped" && config.plane !== "split" ? "pnpm stack:prod --background" : "pnpm stack:doctor"}`
  )
  return 1
}

/**
 * The end of the terminal's part of the setup: one line that says where to go on. With the gate
 * running and no passkey yet that is the phone, with a code that works once; `next` is what to run
 * while the gate does not.
 */
async function handOver(deps: Deps, next: string): Promise<number> {
  let host: string
  try {
    host = await resolveHost(deps, true)
  } catch {
    host = "localhost"
  }
  const config = configFor(deps, "prod", host)
  if (config.plane === "split") {
    // The code takes the owner's sudo password and a running plane gate, so it is not issued here.
    deps.out(
      `Next: with the plane running (pnpm stack:status), run pnpm stack:gate enrol-code, open ${new URL("enroll", config.url).href} on your phone and type the code.`
    )
    return 0
  }
  if (!(await isRunning(deps, config, "gate"))) {
    deps.out(`Next: ${next}`)
    return 0
  }
  if (await passkeyEnrolled(deps, config)) {
    deps.out(
      "A passkey can open eido already. To add a phone, or after losing one: pnpm stack:gate enrol-code"
    )
    deps.out(`Next: open ${config.url} and go on there.`)
    return 0
  }
  const socket = controlSocket(config)
  const issued =
    socket === undefined ? undefined : await deps.enrolmentCode(socket)
  if (issued === undefined) {
    deps.err(
      "FAIL: eido runs, but gave no code for your phone. Run pnpm stack:gate enrol-code to see why."
    )
    return 1
  }
  deps.out("The code works once, for ten minutes.")
  deps.out(
    `Open ${new URL("enroll", config.url).href} on your phone and type this code: ${issued.code}`
  )
  return 0
}

/** What still stops eido after setup, in the doctor's words; true when nothing does. */
async function nothingStops(deps: Deps): Promise<boolean> {
  const { found } = await hostFacts(hostProbe(deps), {
    serve: true,
    kind: "start",
    unlocking: true,
  })
  const blocking = found.filter(({ stopsStart }) => stopsStart === true)
  for (const line of blockingLines(blocking)) deps.err(line)
  return blocking.length === 0
}

/** Whether the running gate reports a passkey (GET /passkey/status, `enrolled`); false when it cannot be read. */
async function passkeyEnrolled(
  deps: Deps,
  config: StackConfig
): Promise<boolean> {
  const url = config.processes.find((spec) => spec.name === "gate")?.healthUrl
  if (url === undefined) return false
  try {
    const body: unknown = JSON.parse(await (await deps.fetch(url)).text())
    return (
      typeof body === "object" &&
      body !== null &&
      Object.entries(body).some(
        ([key, value]) => key === "enrolled" && value === true
      )
    )
  } catch {
    return false
  }
}

/** A pnpm command through the pnpm that ran this command when there is one, else `pnpm` on the path. */
export function pnpmCommand(
  deps: Pick<Deps, "env" | "nodePath">,
  args: readonly string[]
): { command: string; args: string[] } {
  const script = deps.env["npm_execpath"]
  return script !== undefined && /pnpm/.test(script)
    ? { command: deps.nodePath, args: [script, ...args] }
    : { command: "pnpm", args: [...args] }
}

/** Said after a step that stopped: every step before it is done and is not done again. */
const GO_ON = "Then run pnpm stack:bootstrap again; it goes on from here."

/** The first run as one command (#648); see the header. Each step is skipped or quick when it was done. */
async function bootstrap(
  deps: Deps,
  settingsPath: string,
  fileSettings: StackSettings
): Promise<number> {
  const mac = deps.platform === "darwin"
  const total = mac ? 4 : 3
  let at = 0
  const step = (what: string) => deps.out(`[${++at}/${total}] ${what}`)
  const run = async (what: string, command: string, args: string[]) => {
    deps.out(`$ ${what}`)
    const code = await deps.interactive(command, args, { cwd: deps.repoRoot })
    if (code !== 0) {
      deps.err(`FAIL: ${what} exited with code ${code}`)
      deps.err(GO_ON)
    }
    return code
  }
  step("Fetch the program that runs the AI model")
  let code = await run("llama fetch --build-only", deps.nodePath, [
    "--disable-warning=ExperimentalWarning",
    pathsFor(deps.platform).join(deps.repoRoot, "infra", "llama", "bin.ts"),
    "fetch",
    "--build-only",
  ])
  if (code !== 0) return code
  step("Make a safe place for your sign-ins")
  code = await runSetup(deps, settingsPath, fileSettings)
  if (code !== 0) return code
  const setUp: Deps = {
    ...deps,
    env: applyStackSettings(
      deps.env,
      readStackSettings(deps.files, settingsPath, deps.platform)
    ),
  }
  step("Start eido (the first time takes a few minutes)")
  code = await boot(setUp, true)
  if (code !== 0) {
    deps.err(GO_ON)
    return code
  }
  if (mac) {
    step("Start eido at every login")
    const { fact } = await loginAgentFact(hostProbe(setUp))
    code = fact.code === "on" ? 0 : await installAgent(setUp)
    if (code !== 0) {
      deps.err(GO_ON)
      return code
    }
  } else
    deps.out(
      "Start at login is macOS only (ADR 0013); after a restart run pnpm stack:prod --background."
    )
  deps.out("eido runs. The rest of the setup is in the app.")
  return await handOver(setUp, "pnpm stack:bootstrap")
}

/**
 * Takes back a setting from the app that was still being tried when eido was cut off. Damaged settings
 * are left to whoever reads them next, who says so.
 */
function undoTriedSetting(deps: Deps): void {
  const config = configFor(deps, "prod", "localhost")
  const trying = runFilePath(config, "setting-trying")
  const text = deps.files.read(trying)
  if (text === undefined) return
  let back: string[]
  try {
    back = putBackTried(
      deps.files,
      settingsPathOf(deps),
      deps.platform,
      parseTried(text)
    )
  } catch {
    return
  }
  if (back.length > 0) {
    const why = `eido was cut off while it tried ${back.join(", ")}`
    remember(deps, config, "setting-put-back", why)
    deps.out(`${why}; the old value is back`)
  }
  deps.files.remove(trying)
}

/** The commands that start something, which an update that is not over decides about. */
const STARTS: ReadonlySet<Parsed["command"]> = new Set([
  "dev",
  "prod",
  "boot",
  "restart",
  "install",
  "bootstrap",
  "reload",
])

/** Why `command` may not run while an update is on its way, or undefined when it may. */
function updateRefusal(
  deps: Deps,
  command: Parsed["command"]
): string | undefined {
  if (!STARTS.has(command) && command !== "stop") return undefined
  const turn = deps.updateTurn()
  // Once eido is being replaced, the end of the update starts it whatever a stop said, and a stop of
  // what is tried would be taken for a version that does not work.
  const heldBack = command !== "stop" || deps.replacing()
  if (turn === "wait" || (turn === "go" && command === "stop" && heldBack))
    return "eido is being updated and starts by itself when that is done. pnpm stack:status shows when it runs."
  return turn === "recover" && heldBack
    ? `an update was cut off. Run pnpm stack:update to finish it${command === "stop" ? ", which starts eido; then stop it" : ""}.`
    : undefined
}

/** Says why a command failed, and for settings that cannot be read what puts them right. */
export function sayFailure(deps: Deps, error: unknown): void {
  deps.err(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
  if (!(error instanceof SettingsError)) return
  const mends =
    error.kind === "open-to-others" ||
    canMend(deps.files, settingsPathOf(deps), deps.platform)
  deps.err(`Next: ${mends ? "pnpm stack:doctor --fix" : "pnpm stack:setup"}`)
}

/** `deps` with stack.env under the environment, as every command sees it. */
export const withStackSettings = (deps: Deps): Deps => ({
  ...deps,
  env: applyStackSettings(
    deps.env,
    readStackSettings(deps.files, settingsPathOf(deps), deps.platform)
  ),
})

export async function main(
  argv: readonly string[],
  deps: Deps
): Promise<number> {
  const parsed = parseArgs(argv)
  if (parsed === undefined) {
    deps.err(USAGE)
    return 2
  }
  try {
    const refusal = updateRefusal(deps, parsed.command)
    if (refusal !== undefined) {
      deps.err(`FAIL: ${refusal}`)
      return 1
    }
    if (parsed.command === "doctor")
      return await doctor(deps, parsed.serve, parsed.flags)
    // Closing never waits for settings: the pid files and the agent are found without them.
    if (parsed.command === "stop")
      return await stop(lookWithSettings(deps).deps)
    if (parsed.command === "uninstall")
      return await uninstall(lookWithSettings(deps).deps)
    const settingsPath = settingsPathOf(deps)
    // While the supervisor tries a setting it runs no `heal`, so one that is found there is left over.
    if (STARTS.has(parsed.command) || parsed.command === "heal")
      undoTriedSetting(deps)
    let fileSettings: StackSettings
    if (parsed.command === "setup" || parsed.command === "bootstrap") {
      const { settings, changed } = mendStackSettings(deps, settingsPath)
      if (changed === "settings" && parsed.command === "bootstrap") {
        deps.err(
          "Nothing was started, so you can look at these settings first. Run pnpm stack:bootstrap again to start with them."
        )
        return 1
      }
      fileSettings = settings
    } else
      fileSettings = readStackSettings(deps.files, settingsPath, deps.platform)
    const withSettings: Deps = {
      ...deps,
      env: applyStackSettings(deps.env, fileSettings),
    }
    switch (parsed.command) {
      case "dev":
      case "prod":
        return await start(withSettings, parsed.command, parsed.flags)
      case "status":
        return await status(withSettings, parsed.flags)
      case "setup": {
        const code = await runSetup(withSettings, settingsPath, fileSettings)
        if (code !== 0) return code
        const written = readStackSettings(
          deps.files,
          settingsPath,
          deps.platform
        )
        const setUp: Deps = {
          ...deps,
          env: applyStackSettings(deps.env, written),
        }
        if (!isSplit(setUp) && !(await nothingStops(setUp))) return 1
        return await handOver(
          setUp,
          deps.platform === "darwin"
            ? "pnpm stack:bootstrap"
            : "pnpm stack:prod --background"
        )
      }
      case "keychain":
        return await storePassphrase(withSettings)
      case "bootstrap":
        if (isSplit(withSettings)) {
          deps.err(BOOTSTRAP_REFUSAL)
          return 1
        }
        return await bootstrap(deps, settingsPath, fileSettings)
      case "install":
        return await installAgent(withSettings)
      case "boot":
        return await boot(withSettings)
      case "heal": {
        const healed = await heal(withSettings)
        if (healed === "started")
          addRepaired(setupFileDeps(withSettings), "start-again")
        return healed === "failed" ? 1 : 0
      }
      case "reload":
        return await reload(withSettings)
      case "restart":
        return await restart(withSettings)
      case "gate":
        return await gate(withSettings, parsed.script, parsed.args)
    }
  } catch (error) {
    // These two mend the settings themselves, so what they say is what is left to do by hand.
    if (parsed.command === "setup" || parsed.command === "bootstrap")
      deps.err(`FAIL: ${(error as Error).message}`)
    else sayFailure(deps, error)
    return 1
  }
}
