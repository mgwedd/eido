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
//   doctor  read-only checks, each ok, warn or fail with the command that fixes it; exit 1 on a fail
//   setup   creates the gate keychain if missing, asks for unset settings, writes stack.env, runs doctor
//   gate    runs the gate's connect, enrol-code or passkeys script with the stack's gate environment
// `pnpm stack:install`, `pnpm stack:uninstall` (#629, macOS)
//   install    writes and loads the login agent com.eido.stack (agent.ts), which runs the
//              supervisor at login and keeps it running; the supervisor starts the prod stack
//   uninstall  boots the agent out and removes its plist; the stack's processes keep running
//   boot       what the agent runs first: `prod --background`, unless a stack process already runs
//   heal       what the agent runs every minute after that: it starts again whatever crashed (a pid
//              file whose process is gone; stop removes them), waiting longer after each try
// `pnpm stack:update` (infra/update, ADR 0024): after a git pull, puts this checkout's commit in
//   `<stackDir>/app/versions`, tries it, and only then changes over; going back is automatic. From
//   then on every command here runs the installed version's code (update/hand-over.ts).
//   restart    stops the installed version and starts it again on the build it has. In split mode and
//              on Windows it is what `stack:update` runs, in place: check and build while the old
//              version runs, and only then stop it and start the new one. With the login agent
//              installed it loads the agent again, so the supervisor runs the new code too and its
//              boot starts prod; without it, prod starts in the background. Split mode's daemons
//              are left alone, so there it restarts web and, unless the plane was applied from this
//              commit, says how to update it and exits 1.
// `pnpm stack:bootstrap` (#648): the whole first run as one command, safe to rerun. It installs the
//   dependencies, installs the pinned llama-server build (no model: that is the Admin page's job),
//   runs setup, starts the prod stack, registers the login agent (macOS) and ends by printing the
//   first enrolment code with the first-run page's address. Once a passkey exists it issues no code.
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
import { planeGateCommand } from "../host/plane-gate.ts"
import { DEFAULT_FIRST_ID, planeLayout } from "../host/plane.ts"
import { main as serveRoutes } from "../tailscale/cli.ts"
import type { Fetch } from "../tailscale/measure.ts"
import { parseDnsName } from "../tailscale/serve-routes.ts"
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
  checkStack,
  failed,
  formatCheck,
  nextCommand,
  runDoctor,
  type Check,
  type DoctorDeps,
} from "./doctor.ts"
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
import {
  applyStackSettings,
  readStackSettings,
  stackSettingsPath,
  type FileStat,
  type StackSettings,
} from "./settings.ts"
import { runSetup, type SetupDeps } from "./setup.ts"
import { awakeClock } from "../update/awake.ts"
import type { Turn } from "../update/journal.ts"
import { stableRoot, versionOf } from "../update/layout.ts"
import {
  answers,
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
  /** This code is an installed version that an update built already, so a start builds nothing. */
  prebuilt: boolean
  /** Whether an update lets eido start now (update/journal.ts). */
  updateTurn: () => Turn
  /** An update runs or was cut off. */
  updating: () => boolean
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
  readerDoctor: DoctorDeps["readerDoctor"]
  freeBytes: DoctorDeps["freeBytes"]
  remoteMain: DoctorDeps["remoteMain"]
  interactive: SetupDeps["interactive"]
  ask: SetupDeps["ask"]
  out: (line: string) => void
  err: (line: string) => void
}

const USAGE =
  "usage: stack dev|prod|stop|status|doctor [--no-serve] [--background] | setup | keychain | bootstrap | install | uninstall | boot | heal | restart | update [--older] | gate assistant-link|connect|enrol-code|passkeys [args]"

export const GATE_SCRIPTS = [
  "assistant-link",
  "connect",
  "enrol-code",
  "passkeys",
] as const
type GateScript = (typeof GATE_SCRIPTS)[number]
const isGateScript = (value: string | undefined): value is GateScript =>
  GATE_SCRIPTS.some((script) => script === value)

const PORT_VARIABLES: Record<ProcessName, string> = {
  gate: "EIDO_GATE_PHONE_PORT",
  core: "EIDO_CORE_PORT",
  web: "EIDO_WEB_PORT",
}

type Flags = { serve: boolean; background: boolean }

export type Parsed =
  | {
      command:
        | "dev"
        | "prod"
        | "stop"
        | "status"
        | "doctor"
        | "setup"
        | "keychain"
        | "bootstrap"
        | "install"
        | "uninstall"
        | "boot"
        | "heal"
        | "restart"
      flags: Flags
    }
  | { command: "gate"; script: GateScript; args: string[] }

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
    command === "restart"
  )
    return rest.length === 0
      ? { command, flags: { serve: true, background: false } }
      : undefined
  if (
    command !== "dev" &&
    command !== "prod" &&
    command !== "stop" &&
    command !== "status" &&
    command !== "doctor"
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

/** Stops the named processes in reverse start order and removes their pid files. */
export async function stopAll(
  deps: Deps,
  config: StackConfig,
  names: readonly ProcessName[]
) {
  const control =
    deps.control ??
    processControl(deps.platform, deps.exec, {
      signalGroup: deps.signalGroup,
      groupAlive: deps.groupAlive,
    })
  const stopDeps = {
    argsOf: (pid: number) => control.argsOf(pid),
    control,
    bootedAt: deps.bootedAt,
    clock: deps.clock,
  }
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

export function doctorDeps(deps: Deps): DoctorDeps {
  return {
    platform: deps.platform,
    env: deps.env,
    home: deps.home,
    repoRoot: deps.repoRoot,
    nodeVersion: deps.nodeVersion,
    exec: deps.exec,
    fetch: deps.fetch,
    files: deps.files,
    sha256: deps.sha256,
    now: deps.clock.now,
    readerDoctor: deps.readerDoctor,
    freeBytes: deps.freeBytes,
    remoteMain: deps.remoteMain,
  }
}

async function doctor(deps: Deps, flags: Flags): Promise<number> {
  const checks = await runDoctor(doctorDeps(deps), {
    serve: flags.serve,
    quick: false,
  })
  for (const check of checks)
    for (const line of formatCheck(check)) deps.out(line)
  const failures = failed(checks).length
  deps.out(
    failures === 0
      ? "doctor: no failures"
      : `doctor: ${failures} failure${failures === 1 ? "" : "s"}`
  )
  const next = nextCommand(checks)
  if (next !== undefined) deps.out(`Next: ${next}`)
  return failures === 0 ? 0 : 1
}

/**
 * Doctor's failures that block a start, printed with their fixes; true when there is none. `ports`
 * includes the ports check: start leaves it to its own, stricter one, and a restart asks it here,
 * where a port the running stack holds is fine and anyone else's is not.
 */
export async function preflight(
  deps: Deps,
  flags: Flags,
  mode: Mode,
  ports = false
): Promise<boolean> {
  const checks = await runDoctor(doctorDeps(deps), {
    serve: flags.serve,
    quick: true,
    starting: true,
    // Only prod's gate unlocks its own keychain (#1380).
    unlocking: mode === "prod",
  })
  // The stack runs without inference: a missing model or a stopped llama-server is the Admin
  // page's to fix (#628), so neither blocks a start. A model that fails its pin still does.
  const blocking = failed(checks).filter(
    (check: Check) =>
      (ports || check.id !== "ports") && check.startsWithoutIt !== true
  )
  for (const check of blocking)
    for (const line of formatCheck(check)) deps.err(line)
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
export async function headCommit(deps: Deps): Promise<string | undefined> {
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
  background: boolean
): Promise<{ started: Started[]; failure: string | undefined }> {
  const probe = probeWith(deps.fetch)
  const named = specs.map((spec) => withCommit(deps, config, spec))
  const { started, failure } = await startInOrder(named, {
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
      deps.files.write(
        pidFile(config, spec.name),
        `${JSON.stringify(record)}\n`
      )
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
  if (failure !== undefined) {
    const last = started.at(-1)?.spec.name ?? specs[0]?.name ?? "gate"
    const reason = `${failure}; see ${logFile(config, last)}`
    deps.err(`FAIL: ${reason}`)
    await stopAll(
      deps,
      config,
      started.map((s) => s.spec.name)
    )
    // For doctor: the pid files are gone now, as they are after a deliberate stop.
    remember(deps, config, "start-failed", reason)
  } else remember(deps, config, "start-failed", undefined)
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
  if (deps.prebuilt) return true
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
const applyRoutes = async (deps: Deps, config: StackConfig): Promise<boolean> =>
  (await serveRoutes(["apply", ...config.serveFlags], serveDeps(deps))) === 0

/** Starts the processes of `config` in order, on the build `buildProd` made when `mode` is prod. */
async function launchAll(
  deps: Deps,
  config: StackConfig,
  mode: Mode,
  background: boolean
): Promise<{ started: Started[]; failure: string | undefined }> {
  for (const dir of config.privateDirs) deps.files.ensurePrivateDir(dir)
  if (mode === "prod" && !deps.prebuilt) deps.webBuild.swap()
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
    background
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
    for (const message of busy) deps.err(`FAIL: ${message}`)
    deps.err("Nothing was started.")
    return 1
  }

  if (flags.serve && !(await applyRoutes(deps, config))) {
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

  const { started, failure } = await launchAll(
    deps,
    config,
    mode,
    flags.background
  )
  // The owner started or replaced the stack, so a restart still owed is settled either way.
  forgetHeal(deps, config)
  if (failure !== undefined) return 1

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
  await stopAll(deps, config, names)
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
  deps.files.write(
    paths.plistPath,
    buildAgentPlist({
      home: deps.home,
      node: deps.nodePath,
      // Never one version's own directory: the next update removes it.
      repoRoot: stableRoot(deps.repoRoot),
      env: agentEnv(deps.env),
    })
  )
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

/** The agent's first step: start prod in the background, unless any stack process runs. */
async function boot(deps: Deps): Promise<number> {
  const config = configFor(deps, "prod", "localhost")
  const running = await runningNames(deps, config)
  if (running.length > 0) {
    deps.out(
      `boot: ${running.join(", ")} already running; the stack is left as it is`
    )
    return 0
  }
  return await start(deps, "prod", { serve: true, background: true })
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
 * checks, the build and its copy, and the serve routes. The config to start, or undefined once the
 * failure is printed. Nothing that runs is touched either way.
 */
async function prepareReplacement(
  deps: Deps
): Promise<StackConfig | undefined> {
  try {
    if (
      !(await preflight(deps, { serve: true, background: true }, "prod", true))
    )
      return undefined
    const config = configFor(deps, "prod", await resolveHost(deps, true))
    if (!(await buildProd(deps, "nothing was replaced"))) return undefined
    return (await applyRoutes(deps, config)) ? config : undefined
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
  const { failure } = await launchAll(deps, config, "prod", true)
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
 * Starts only what crashed, on the build it ran before, beside a gate that is still up. A gate
 * that crashed, or a try like this that failed, takes the whole stack instead (`replaceAll`).
 */
async function restartCrashed(
  deps: Deps,
  found: HealFinding
): Promise<boolean> {
  const base = configFor(deps, "prod", "localhost")
  const mode = readRecord(deps, base, "gate")?.mode ?? "prod"
  const config = configFor(deps, mode, await resolveHost(deps, true))
  await stopAll(deps, config, found.crashed)
  const specs = config.processes.filter((spec) =>
    found.crashed.includes(spec.name)
  )
  return (
    (await launchInOrder(deps, config, specs, mode, true)).failure === undefined
  )
}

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
 * process is gone is a crash: every deliberate stop, `stack:stop` and Stop core on the Admin page,
 * removes the pid file. Then it starts what crashed again. A try that fails is owed (`heal.json`)
 * and made again, after a wait that grows with each try. Tries are counted until the stack has
 * stayed up for `HEAL_STEADY_MS`, so a process that keeps crashing soon after it starts waits
 * longer each time too. Split mode's daemons are launchd's to restart.
 */
async function heal(deps: Deps): Promise<number> {
  if (isSplit(deps)) return 0
  // The update stops and starts the same processes, and says itself how it ended.
  if (deps.updating()) return 0
  const config = configFor(deps, "prod", "localhost")
  const first = await lookForCrash(deps, config)
  const since = deps.clock.now() - (first.state?.at ?? 0)
  if (!first.due) {
    if (first.state !== undefined && since >= HEAL_STEADY_MS)
      forgetHeal(deps, config)
    return 0
  }
  if (first.state !== undefined && since < healBackoffMs(first.state.attempts))
    return 0
  await deps.clock.sleep(HEAL_CONFIRM_MS)
  const found = await lookForCrash(deps, config)
  if (!found.due || deps.updating()) return 0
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
        ? await restartCrashed(deps, found)
        : await replaceAll(deps)
  } catch (error) {
    deps.err(`FAIL: ${(error as Error).message}`)
  }
  // Gone when `stack:stop` ran meanwhile: then nothing is owed.
  if (deps.files.exists(healPath(config))) record(!worked)
  if (worked) return 0
  deps.err(
    `heal: that did not work; trying again in ${healBackoffMs(attempts) / 60_000} min`
  )
  return 1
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
  const { check, running } = await checkStack(doctorDeps(deps), config)
  deps.out(
    `Next: ${check.status === "fail" || running || config.plane === "split" ? "pnpm stack:doctor" : "pnpm stack:prod --background"}`
  )
  return 1
}

/**
 * The end of setup (#660): with the gate running, issue the first phone enrolment code and say
 * where to enter it (doctor then reports the stack's own ports as in use, so this does not wait
 * on doctor). With the gate stopped and doctor clean, say how to get one once the stack is up.
 */
async function firstCode(deps: Deps, healthy: boolean): Promise<number> {
  let host: string
  try {
    host = await resolveHost(deps, true)
  } catch {
    host = "localhost"
  }
  const config = configFor(deps, "prod", host)
  const enrol = new URL("enroll", config.url).href
  if (!(await isRunning(deps, config, "gate"))) {
    if (healthy)
      deps.out(
        `To enrol your phone: start the stack (pnpm stack:prod), run pnpm stack:gate enrol-code and enter the code at ${enrol}`
      )
    return 0
  }
  if (await passkeyEnrolled(deps, config)) {
    deps.out(
      "A passkey is already enrolled, so no first-run code is issued. To add a phone or recover after a lost one: pnpm stack:gate enrol-code"
    )
    return 0
  }
  const code = await gate(deps, "enrol-code", [])
  if (code === 0) deps.out(`Enter the code on your phone at ${enrol}`)
  return code
}

/**
 * The end of setup in split mode (#795): no code is issued here, since that takes the owner's sudo
 * password and a running plane gate. Say how to get the first one instead.
 */
async function splitFirstCode(deps: Deps, healthy: boolean): Promise<number> {
  if (!healthy) return 0
  let host: string
  try {
    host = await resolveHost(deps, true)
  } catch {
    host = "localhost"
  }
  const enrol = new URL("enroll", configFor(deps, "prod", host).url).href
  deps.out(
    `To enrol your phone: with the plane running (pnpm stack:status), run pnpm stack:gate enrol-code and enter the code at ${enrol}`
  )
  return 0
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

/** `pnpm install` through the pnpm that ran this command when there is one, else `pnpm` on the path. */
export function pnpmCommand(
  deps: Pick<Deps, "env" | "nodePath">,
  args: readonly string[]
): { command: string; args: string[] } {
  const script = deps.env["npm_execpath"]
  return script !== undefined && /pnpm/.test(script)
    ? { command: deps.nodePath, args: [script, ...args] }
    : { command: "pnpm", args: [...args] }
}

/** The first run as one command (#648); see the header. */
async function bootstrap(
  deps: Deps,
  settingsPath: string,
  fileSettings: StackSettings
): Promise<number> {
  const run = async (what: string, command: string, args: string[]) => {
    deps.out(`$ ${what}`)
    const code = await deps.interactive(command, args, { cwd: deps.repoRoot })
    if (code !== 0) deps.err(`FAIL: ${what} exited with code ${code}`)
    return code
  }
  const install = pnpmCommand(deps, ["install", "--frozen-lockfile"])
  let code = await run(
    "pnpm install --frozen-lockfile",
    install.command,
    install.args
  )
  if (code !== 0) return code
  code = await run("llama fetch --build-only", deps.nodePath, [
    "--disable-warning=ExperimentalWarning",
    pathsFor(deps.platform).join(deps.repoRoot, "infra", "llama", "bin.ts"),
    "fetch",
    "--build-only",
  ])
  if (code !== 0) return code
  code = await runSetup(deps, settingsPath, fileSettings)
  if (code !== 0) return code
  const setUp: Deps = {
    ...deps,
    env: applyStackSettings(
      deps.env,
      readStackSettings(deps.files, settingsPath, deps.platform)
    ),
  }
  code = await boot(setUp)
  if (code !== 0) return code
  if (deps.platform === "darwin") {
    code = await installAgent(setUp)
    if (code !== 0) return code
  } else
    deps.out(
      "Start at login is macOS only (ADR 0013); after a restart run pnpm stack:prod --background."
    )
  return await firstCode(setUp, true)
}

/** The commands that start something, which an update that is not over decides about. */
const STARTS: ReadonlySet<Parsed["command"]> = new Set([
  "dev",
  "prod",
  "boot",
  "restart",
  "install",
  "bootstrap",
])

/** Why `command` may not run while an update is on its way, or undefined when it may. */
function updateRefusal(
  deps: Deps,
  command: Parsed["command"]
): string | undefined {
  if (!STARTS.has(command) && command !== "stop") return undefined
  const turn = deps.updateTurn()
  if (turn === "wait")
    return "eido is being updated and starts by itself when that is done. pnpm stack:status shows when it runs."
  return turn === "recover" && command !== "stop"
    ? "an update was cut off. Run pnpm stack:update to finish it."
    : undefined
}

/** `deps` with stack.env under the environment, as every command sees it. */
export const withStackSettings = (deps: Deps): Deps => ({
  ...deps,
  env: applyStackSettings(
    deps.env,
    readStackSettings(
      deps.files,
      stackSettingsPath(deps.env, deps.home, deps.platform),
      deps.platform
    )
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
    const settingsPath = stackSettingsPath(deps.env, deps.home, deps.platform)
    const fileSettings = readStackSettings(
      deps.files,
      settingsPath,
      deps.platform
    )
    const withSettings: Deps = {
      ...deps,
      env: applyStackSettings(deps.env, fileSettings),
    }
    switch (parsed.command) {
      case "dev":
      case "prod":
        return await start(withSettings, parsed.command, parsed.flags)
      case "stop":
        return await stop(withSettings)
      case "status":
        return await status(withSettings, parsed.flags)
      case "doctor":
        return await doctor(withSettings, parsed.flags)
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
        const checked = await doctor(setUp, parsed.flags)
        const issued = isSplit(setUp)
          ? await splitFirstCode(setUp, checked === 0)
          : await firstCode(setUp, checked === 0)
        return issued === 0 ? checked : issued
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
      case "uninstall":
        return await uninstall(withSettings)
      case "boot":
        return await boot(withSettings)
      case "heal":
        return await heal(withSettings)
      case "restart":
        return await restart(withSettings)
      case "gate":
        return await gate(withSettings, parsed.script, parsed.args)
    }
  } catch (error) {
    deps.err(`FAIL: ${(error as Error).message}`)
    return 1
  }
}
