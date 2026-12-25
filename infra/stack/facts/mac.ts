// The Mac itself: Node, the installed packages, free space, disk encryption, and what keeps eido
// running: its processes, the login agent and the ports.
import { fact } from "@eido/schemas"

import { fileVaultFinding } from "../../host/checks.ts"
import { agentLayout, agentPrintArgs } from "../agent.ts"
import {
  healthUrl,
  logFilePath,
  pathsFor,
  pidFilePath,
  runFilePath,
  type ProcessName,
  type StackConfig,
} from "../config.ts"
import { parseHealState } from "../heal-state.ts"
import {
  describePlaneDaemon,
  planeDaemon,
  planeHealth,
  PLANE_DAEMONS,
} from "../plane-status.ts"
import { describeListeners, listenersOn, type Exec } from "../ports.ts"
import { canMend, SettingsError, stackSettingsPath } from "../settings.ts"
import { mountOptions, parseDf, volumeProblem } from "../volume.ts"
import { processControl } from "../process-control.ts"
import { healthProblem, parsePidRecord, recordRuns } from "../supervise.ts"
import {
  isRecord,
  list,
  nearestExisting,
  parseJson,
  plistPaths,
  reason,
  setting,
  type Found,
  type HostProbe,
} from "./probe.ts"

/** Whether `version` (v24.3.0) meets an engines range of the form `>=24`, `>=24.1` or `>=24.1.2`. */
export function meetsEngines(
  version: string,
  range: string
): boolean | undefined {
  const wanted = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim())
  const actual = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (wanted === null || actual === null) return undefined
  for (let i = 1; i <= 3; i++) {
    const a = Number(actual[i])
    const w = Number(wanted[i] ?? 0)
    if (a !== w) return a > w
  }
  return true
}

/** The setting that moves each port, for a port another program holds. */
export const PORT_VARIABLES = {
  gate: "EIDO_GATE_PHONE_PORT",
  core: "EIDO_CORE_PORT",
  web: "EIDO_WEB_PORT",
} as const satisfies Record<ProcessName, string>

const inRepo = (probe: HostProbe, ...parts: string[]): string =>
  pathsFor(probe.platform).join(probe.repoRoot, ...parts)

export function nodeFact(probe: HostProbe): Found {
  const manifest = parseJson(probe.files.read(inRepo(probe, "package.json")))
  const engines = isRecord(manifest) ? manifest["engines"] : undefined
  const range = isRecord(engines) ? engines["node"] : undefined
  const meets =
    typeof range === "string"
      ? meetsEngines(probe.nodeVersion, range)
      : undefined
  if (typeof range !== "string" || meets === undefined)
    return {
      fact: fact("mac.node", "unknown"),
      technical:
        typeof range === "string"
          ? `cannot compare node ${probe.nodeVersion} with engines ${range}`
          : "package.json has no engines.node range; run git checkout package.json",
      stopsStart: true,
    }
  return meets
    ? {
        fact: fact("mac.node", "ok"),
        technical: `node ${probe.nodeVersion} (${range})`,
      }
    : {
        fact: fact(
          "mac.node",
          "old",
          `${range.replace(/^>=\s*/, "")} or newer`
        ),
        technical: `node ${probe.nodeVersion} does not meet engines ${range}`,
        stopsStart: true,
      }
}

/** The packages eido is built from: there at all, and the ones this version names. */
export function partsFact(probe: HostProbe): Found {
  if (!probe.files.exists(inRepo(probe, "node_modules", ".modules.yaml")))
    return {
      fact: fact("mac.parts", "missing"),
      technical: `node_modules is not installed in ${probe.repoRoot}`,
      stopsStart: true,
    }
  const wanted = probe.files.read(inRepo(probe, "pnpm-lock.yaml"))
  const installed = probe.files.read(
    inRepo(probe, "node_modules", ".pnpm", "lock.yaml")
  )
  return wanted !== undefined && installed !== undefined && wanted !== installed
    ? {
        fact: fact("mac.parts", "out-of-date"),
        technical: "pnpm-lock.yaml is not the one last installed",
      }
    : { fact: fact("mac.parts", "ok") }
}

const DAY_MS = 24 * 60 * 60_000

/** More names than this say no more to a person than their number. */
const MOST_NAMES = 3
const shortList = (names: readonly string[]): string =>
  names.length <= MOST_NAMES
    ? list(names)
    : list([...names.slice(0, MOST_NAMES), `${names.length - MOST_NAMES} more`])

/**
 * Whether the settings can be used: `unreadable` is why the file cannot, `misfit` why its values,
 * or one set in the environment, make no config. `config` finds the note the app's
 * settings leave when eido did not start with one; a day later it is no news any more.
 */
export function settingsFact(
  probe: HostProbe,
  { unreadable, misfit }: { unreadable?: Error; misfit?: Error },
  config: StackConfig | undefined
): Found {
  const settingsPath = stackSettingsPath(probe.env, probe.home, probe.platform)
  if (unreadable !== undefined) {
    const { kind, lost } =
      unreadable instanceof SettingsError
        ? unreadable
        : { kind: "damaged" as const, lost: [] }
    const code =
      kind === "damaged" && canMend(probe.files, settingsPath, probe.platform)
        ? "mendable"
        : kind
    return {
      fact: fact(
        "mac.settings",
        code,
        lost.length === 0 ? undefined : shortList(lost)
      ),
      technical: unreadable.message,
      stopsStart: true,
    }
  }
  if (misfit !== undefined)
    return {
      fact: fact("mac.settings", "invalid"),
      technical: misfit.message,
      stopsStart: true,
    }
  const note =
    config === undefined ? undefined : runFilePath(config, "setting-put-back")
  const putBackAt =
    note === undefined ? undefined : probe.files.modifiedAt(note)
  if (
    note !== undefined &&
    putBackAt !== undefined &&
    probe.now() - putBackAt < DAY_MS
  )
    return {
      fact: fact("mac.settings", "put-back"),
      technical: probe.files.read(note)?.trim() ?? note,
    }
  // Windows has no mode bits, and no check of its access lists is built (ADR 0013).
  return probe.platform === "win32"
    ? {
        fact: fact("mac.settings", "not-checked"),
        technical:
          "stack.env permissions are not checked on Windows (ADR 0013)",
      }
    : { fact: fact("mac.settings", "ok") }
}

const GB = 1024 ** 3
/** Below this eido still runs, but its databases, its backups and the next build are close to failing. */
const LOW_DISK_BYTES = 5 * GB

export function diskFact(probe: HostProbe, config: StackConfig): Found {
  const free = probe.freeBytes(nearestExisting(probe, config.stackDir))
  if (free === undefined)
    return {
      fact: fact("mac.disk", "unknown"),
      technical: `could not read the free space for ${config.stackDir}`,
    }
  const left = `${(free / GB).toFixed(1)} GB`
  const technical = `${left} free for ${config.stackDir}`
  return free < LOW_DISK_BYTES
    ? { fact: fact("mac.disk", "low", left), technical }
    : { fact: fact("mac.disk", "ok"), technical }
}

export async function fileVaultFact(probe: HostProbe): Promise<Found[]> {
  if (probe.platform !== "darwin") return []
  const run = await probe.exec("fdesetup", ["status"])
  const technical = run.stdout.trim() || reason(run)
  if (/Encryption in progress/i.test(run.stdout))
    return [{ fact: fact("mac.filevault", "turning-on"), technical }]
  if (fileVaultFinding(run.stdout).ok)
    return [{ fact: fact("mac.filevault", "on"), technical }]
  return [
    {
      fact: fact(
        "mac.filevault",
        run.stdout.startsWith("FileVault is Off") ? "off" : "unknown"
      ),
      technical,
    },
  ]
}

const parsePid = (text: string | undefined) =>
  text === undefined ? undefined : parsePidRecord(text)

export type Running = { running: ProcessName[]; crashed: ProcessName[] }

/** What the pid files name, and which of it is gone: every deliberate stop removes the pid file. */
export async function runningProcesses(
  probe: Pick<HostProbe, "platform" | "exec"> & {
    files: Pick<HostProbe["files"], "read">
  },
  config: StackConfig
): Promise<Running> {
  const { argsOf } = processControl(probe.platform, probe.exec)
  const found: Running = { running: [], crashed: [] }
  for (const { name } of config.processes) {
    const record = parsePid(probe.files.read(pidFilePath(config, name)))
    if (record === undefined) continue
    const runs = await recordRuns(record, argsOf)
    ;(runs ? found.running : found.crashed).push(name)
  }
  return found
}

/** The parts of eido in words, for a detail; their names stay in `technical`. */
const PART: Record<ProcessName, string> = {
  gate: "the part that keeps your keys",
  core: "the part that reads your mail and files",
  web: "the app",
}
const parts = (names: readonly ProcessName[]): string =>
  list(names.map((name) => PART[name]))

/** Tries after which a process that keeps stopping needs the owner. */
const MANY_TRIES = 3

/**
 * Whether what the stack started still runs. `watched` says that the login agent runs, so a crash
 * is started again within a minute (`heal`, cli.ts). Core can run and still say that it cannot work,
 * beside a gate that is older than it for example.
 */
export async function processesFact(
  probe: HostProbe,
  config: StackConfig,
  watched: boolean
): Promise<Found> {
  const { running, crashed } = await runningProcesses(probe, config)
  const text = probe.files.read(runFilePath(config, "heal.json"))
  const heal = text === undefined ? undefined : parseHealState(text)
  const failure = probe.files.read(runFilePath(config, "start-failed"))?.trim()
  const down = config.processes
    .map(({ name }) => name)
    .filter((name) => !running.includes(name))
  if (down.length === 0) {
    const core = config.processes.find(({ name }) => name === "core")
    const problem =
      core === undefined
        ? undefined
        : await healthProblem(probe.fetch, core.healthUrl)
    return problem === undefined
      ? {
          fact: fact("mac.processes", "running"),
          technical: `${running.join(", ")} running`,
        }
      : { fact: fact("mac.processes", "core-refuses"), technical: problem }
  }
  const failed =
    failure === undefined || failure === ""
      ? []
      : [`the last start failed: ${failure}`]
  const technical = [
    ...(crashed.length === 0
      ? []
      : [
          `${crashed.join(", ")} stopped unexpectedly; see ${crashed.map((name) => logFilePath(config, name)).join(", ")}`,
        ]),
    ...failed,
    ...(heal === undefined ? [] : [`tried again ${heal.attempts} times`]),
  ].join("; ")
  if (crashed.length === 0 && heal?.pending !== true) {
    // Stopped from the app, which stops core alone, or by `stack:stop`, which stops everything.
    if (running.includes("gate") && down.includes("core"))
      return {
        fact: fact("mac.processes", "core-stopped"),
        technical: "core was stopped",
      }
    if (running.length === 0)
      return failed.length === 0
        ? { fact: fact("mac.processes", "stopped") }
        : { fact: fact("mac.processes", "did-not-start"), technical }
  } else if (watched && (heal?.attempts ?? 0) < MANY_TRIES)
    return {
      fact: fact("mac.processes", "restarting", parts(down)),
      technical,
    }
  if (running.length === 0)
    return { fact: fact("mac.processes", "down"), technical }
  return down.length === 1 && down[0] === "core" && !watched
    ? { fact: fact("mac.processes", "core-stopped"), technical }
    : { fact: fact("mac.processes", "crashed", parts(down)), technical }
}

/**
 * Split mode (#779): the gate, core and parser broker are the plane's LaunchDaemons, checked with
 * launchd and, for the gate and core, their loopback health URL. What is down, or none.
 */
export async function planeDown(
  probe: HostProbe,
  config: StackConfig
): Promise<Found | undefined> {
  const down: string[] = []
  const names: string[] = []
  for (const name of PLANE_DAEMONS) {
    const daemon = await planeDaemon(name, {
      exec: probe.exec,
      exists: probe.files.exists,
    })
    const line = describePlaneDaemon(name, daemon)
    // The broker answers over its socket, which the owner cannot reach.
    const status =
      daemon.state !== "running"
        ? undefined
        : name === "parser"
          ? 200
          : await planeHealth(name, config, probe.fetch)
    if (status === 200) continue
    names.push(name === "parser" ? "the part that opens documents" : PART[name])
    down.push(
      daemon.state === "running" && name !== "parser"
        ? `${line}; ${healthUrl(name, config.ports[name])} ${status === undefined ? "does not answer" : `answers ${status}`}`
        : line
    )
  }
  return down.length === 0
    ? undefined
    : {
        fact: fact("mac.processes", "daemon-stopped", list(names)),
        technical: down.join("; "),
      }
}

/** The process group a pid belongs to (POSIX). */
async function groupOf(exec: Exec, pid: number): Promise<number | undefined> {
  const run = await exec("ps", ["-o", "pgid=", "-p", String(pid)])
  const group = Number(run.stdout.trim())
  return run.code === 0 && Number.isSafeInteger(group) && group > 0
    ? group
    : undefined
}

/**
 * Each port free, or held by what the stack's pid file names for it (the process group on macOS and
 * Linux, the pid itself on Windows), and answering on this machine only.
 */
export async function portsFact(
  probe: HostProbe,
  config: StackConfig
): Promise<Found> {
  const taken: string[] = []
  const exposed: string[] = []
  const lines: string[] = []
  for (const spec of config.processes) {
    const listeners = await listenersOn(probe.exec, spec.port, probe.platform)
    const record = parsePid(probe.files.read(pidFilePath(config, spec.name)))
    const foreign: typeof listeners = []
    for (const listener of listeners) {
      const owner =
        probe.platform === "win32"
          ? listener.pid
          : await groupOf(probe.exec, listener.pid)
      if (record === undefined || owner !== record.pid) foreign.push(listener)
      else if (listener.beyondLoopback === true) {
        exposed.push(PART[spec.name])
        lines.push(
          `${spec.port} (${spec.name}) is reachable beyond loopback, ${describeListeners([listener])}`
        )
      }
    }
    if (foreign.length === 0) continue
    const program = foreign.find(({ command }) => command !== "")?.command
    taken.push(`${spec.port}${program === undefined ? "" : ` (${program})`}`)
    lines.push(
      `${spec.port} (${spec.name}) is in use by ${describeListeners(foreign)}; close it, or set ${PORT_VARIABLES[spec.name]} in stack.env`
    )
  }
  const technical = lines.join("; ")
  if (taken.length > 0)
    return {
      fact: fact("mac.ports", "taken", list(taken)),
      technical,
      stopsStart: true,
    }
  return exposed.length > 0
    ? { fact: fact("mac.ports", "exposed", list(exposed)), technical }
    : { fact: fact("mac.ports", "ok") }
}

/**
 * The login agent com.eido.stack: it starts eido at login and starts again what crashes. A plist
 * that names a file that is gone (a deleted checkout, an old Node) loads and then fails for ever.
 */
export async function loginAgentFact(probe: HostProbe): Promise<Found> {
  const { uid } = probe
  if (probe.platform !== "darwin" || uid === undefined)
    return {
      fact: fact("mac.login-agent", "not-here"),
      technical: "start at login needs launchd (ADR 0013)",
    }
  const { plistPath } = agentLayout(probe.home)
  const plist = probe.files.read(plistPath)
  if (plist === undefined)
    return {
      fact: fact("mac.login-agent", "off"),
      technical: `no ${plistPath}`,
    }
  const gone = plistPaths(plist).filter((path) => !probe.files.exists(path))
  if (gone.length > 0)
    return {
      fact: fact("mac.login-agent", "old-place"),
      technical: `${plistPath} runs ${gone.join(", ")}, which does not exist`,
    }
  const printed = await probe.exec("launchctl", agentPrintArgs(uid))
  return printed.code === 0
    ? { fact: fact("mac.login-agent", "on") }
    : {
        fact: fact("mac.login-agent", "not-loaded"),
        technical: `launchctl print: ${reason(printed)}`,
      }
}

/**
 * The gate keeps its private copy of the file helper in its data directory (#903), and the copy's
 * owner and mode checks mean nothing on a volume that ignores ownership, is not local or is
 * mounted noexec. Node cannot read mount flags, so the gate cannot check this itself (ADR 0006,
 * #932); this does, from `df -P` and `mount`, on the nearest directory that exists. It runs only
 * when the gate has a file helper. The split plane's data directory is fixed on the boot volume.
 */
export async function volumeFact(
  probe: HostProbe,
  config: StackConfig
): Promise<Found[]> {
  const dataDir = config.processes.find((spec) => spec.name === "gate")?.env[
    "EIDO_GATE_DATA_DIR"
  ]
  if (
    probe.platform !== "darwin" ||
    setting(probe.env, "EIDO_FILE_HELPER_PATH") === undefined ||
    dataDir === undefined
  )
    return []
  const existing = nearestExisting(probe, dataDir)
  const df = parseDf((await probe.exec("df", ["-P", existing])).stdout)
  const mounts = await probe.exec("mount", [])
  const options =
    df === undefined || mounts.code !== 0
      ? undefined
      : mountOptions(mounts.stdout, df.device, df.mountPoint)
  const problem =
    options === undefined
      ? "could not be checked: its mount options cannot be read"
      : volumeProblem(options)
  const where = `${dataDir} is on ${df?.mountPoint ?? "a volume"}`
  return problem === undefined
    ? [
        {
          fact: fact("mac.volume", "ok"),
          technical: `${where}, local and honouring ownership`,
        },
      ]
    : [
        {
          fact: fact("mac.volume", "unsafe"),
          technical: `${where}, which ${problem}; set EIDO_GATE_DATA_DIR in stack.env to a directory on the boot volume`,
          stopsStart: true,
        },
      ]
}
