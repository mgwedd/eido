// The real effects for the stack CLI and the supervisor: child processes, signals, files, the
// clock and fetch. Each process runs in its own process group, so stop reaches the children it
// spawns too (node --watch's runner, core's scrubbed re-run, Next's server). No logic.
import { execFile, spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, totalmem, uptime } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

import { readGreetingOverTcp } from "../bridge/health.ts"
import { sha256File } from "../llama/verify.ts"

import { writeWhole } from "../update/files.ts"
import { appLayout, versionOf } from "../update/layout.ts"
import { isReplacing, readUpdateState } from "../update/state.ts"
import {
  isPrebuilt,
  markBuilt,
  markUnfinished,
  webSettings,
} from "../update/version.ts"
import type { Deps } from "./cli.ts"
import { logDirOf, planeOf, platformOf, stackDirOf } from "./config.ts"
import { queryReaderDoctor } from "./messages-reader-client.ts"
import { askEnrolmentCode, askGateFacts } from "./control-socket.ts"
import { TIMED_OUT } from "./facts/probe.ts"
import { helperSourceHash } from "./helper-source.ts"
import type { Exec } from "./ports.ts"
import { processControl } from "./process-control.ts"
import { diskLogFile } from "./log-file.ts"
import { stackLog } from "./log-lines.ts"
import { webBuild } from "./web-build.ts"
import { stableNodePath } from "../node-path.ts"

const repoRoot = join(import.meta.dirname, "..", "..")

const resolveCommand = (command: string) => {
  if (process.platform === "win32" && command === "tailscale")
    return "tailscale.exe"
  return command
}

const exec: Exec = (command, args, limitMs) =>
  new Promise((resolve) => {
    execFile(
      resolveCommand(command),
      [...args],
      // 0 is no limit. A command that hangs may not listen to a polite signal either.
      { timeout: limitMs ?? 0, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr })
        // A numeric code is the program's exit status; anything else means it did not run.
        else if (typeof error.code === "number")
          resolve({ code: error.code, stdout, stderr })
        else if (error.killed === true)
          resolve({
            code: TIMED_OUT,
            stdout,
            stderr: `${command} did not answer in time`,
          })
        else resolve({ code: 127, stdout, stderr: error.message })
      }
    )
  })

// `--import` takes a URL: a bare Windows path (`C:\…`) reads as an unknown `c:` scheme.
const tsHooks = pathToFileURL(join(repoRoot, "infra", "ts-hooks.ts")).href
const logPipe = join(repoRoot, "infra", "stack", "log-pipe.ts")

/** The exit code; null when a signal ended it, or when it could not be started at all. */
const endOf = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => {
    child.once("exit", resolve)
    child.once("error", () => resolve(null))
  })

// Every service's log file holds JSONL records only (#1162): in the background the log pipe
// (log-pipe.ts) runs the service and writes them; in the foreground this process does, and dev
// also prints each record as a readable line.
const launch: Deps["launch"] = (spec, options) => {
  const env = { ...process.env, ...spec.env }
  // Off Windows every service leads its own process group (stop signals the group). On Windows
  // there are no groups, and a child outlives its parent only when detached (Node's documented
  // meaning there), so a background start detaches; a foreground one dies with the supervisor.
  const detached = process.platform !== "win32" || options.background
  if (options.background) {
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        tsHooks,
        logPipe,
        spec.name,
        options.logFile,
        spec.command,
        ...spec.args,
      ],
      { cwd: spec.cwd, env, detached, windowsHide: true, stdio: "ignore" }
    )
    child.unref()
    return {
      pid: child.pid ?? 0,
      exited: endOf(child),
    }
  }
  const log = stackLog({
    component: spec.name,
    file: diskLogFile(options.logFile),
    now: () => new Date(),
    ...(options.prefixOutput ? { terminal: (line) => console.log(line) } : {}),
  })
  log.note("process.start", { service: spec.name })
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env,
    detached,
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const name of ["stdout", "stderr"] as const) {
    const stream = child[name]
    const writer = log[name]
    stream.setEncoding("utf8")
    stream.on("data", (chunk: string) => writer.push(chunk))
    stream.on("end", () => writer.flush())
  }
  return {
    pid: child.pid ?? 0,
    exited: endOf(child),
  }
}

const groupAlive = (pid: number) => {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    // EPERM: the group exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function stackEffects(): Deps {
  const platform = platformOf(process.platform)
  const control = processControl(platform, exec)
  const env = process.env
  const uid = process.getuid?.()
  const layout = appLayout(
    stackDirOf(platform, env, homedir()),
    logDirOf(platform, env, homedir())
  )
  // Versions of their own are for macOS and Linux with one account; elsewhere nothing waits.
  const update = () =>
    platform === "win32" || uid === undefined || planeOf(env) === "split"
      ? undefined
      : readUpdateState(layout, uid, Date.now())
  const web = webBuild(join(repoRoot, "apps", "web"))
  // A version's build says which web settings are in it, also when it was made again in place.
  let settings = ""
  // The updater is put together from this stack, so it is loaded only when it is asked for.
  const updater = async () => {
    if (platform === "win32" || uid === undefined) return undefined
    const { supervisorUpdates } = await import("../update/wiring.ts")
    return supervisorUpdates({ stack, uid, log: (line) => stack.err(line) })
  }
  const stack: Deps = {
    platform,
    control,
    env,
    home: homedir(),
    repoRoot,
    nodePath: stableNodePath(),
    uid,
    prebuilt: () =>
      isPrebuilt(repoRoot, layout.webEnv, update()?.journal !== undefined),
    updateTurn: () => update()?.turn ?? "go",
    updating: () => update()?.journal !== undefined,
    replacing: () => isReplacing(update()?.journal?.phase),
    exec,
    build: () =>
      new Promise((resolve) => {
        settings = webSettings(layout.webEnv)
        // Windows cannot spawn `pnpm` (a .cmd shim) without a shell, so the build runs through the
        // pnpm that ran this command (npm_execpath), the way bootstrap's install does.
        const script = env["npm_execpath"]
        const viaNode = script !== undefined && /pnpm/.test(script)
        const child = spawn(
          viaNode ? process.execPath : "pnpm",
          viaNode
            ? [script, "turbo", "run", "build"]
            : ["turbo", "run", "build"],
          {
            cwd: repoRoot,
            // Turbo tells its maker about each build unless it is told not to.
            env: { ...env, TURBO_TELEMETRY_DISABLED: "1" },
            stdio: "inherit",
            shell: !viaNode && process.platform === "win32",
          }
        )
        child.once("exit", (code) => resolve(code ?? 1))
        child.once("error", () => resolve(1))
      }),
    webBuild: {
      stage: web.stage,
      swap: () => {
        const version = versionOf(repoRoot) !== undefined
        // Not finished between the two: a cut there has the next start build again.
        if (version) markUnfinished(repoRoot)
        web.swap()
        if (version) markBuilt(repoRoot, settings)
      },
    },
    launch,
    bootedAt: () => Date.now() - uptime() * 1000,
    fetch: (url) =>
      fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) }),
    clock: { now: () => Date.now(), sleep: (ms) => sleep(ms) },
    signalGroup: (pid, signal) => {
      try {
        process.kill(-pid, signal)
      } catch {
        // the group is already gone
      }
    },
    groupAlive,
    freeBytes: (path) => {
      try {
        const { bavail, bsize } = statfsSync(path)
        return bavail * bsize
      } catch {
        return undefined
      }
    },
    totalMemory: totalmem(),
    greeting: readGreetingOverTcp,
    update: async () =>
      (await (await updater())?.routes.view()) ?? {
        daily: false,
        looking: false,
        blocked: "unsupported",
      },
    cleanVersions: async () => (await (await updater())?.clean()) ?? false,
    helperSource: (helper) => {
      try {
        return helperSourceHash(repoRoot, helper)
      } catch {
        // A copy of eido without the sources can build no helper, so it can judge none either.
        return undefined
      }
    },
    gateFacts: (socketPath) => askGateFacts(socketPath),
    enrolmentCode: (socketPath) => askEnrolmentCode(socketPath),
    files: {
      exists: (path) => existsSync(path),
      read: (path) =>
        existsSync(path) ? readFileSync(path, "utf8") : undefined,
      write: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
      remove: (path) => rmSync(path, { force: true }),
      ensurePrivateDir: (path) => {
        mkdirSync(path, { recursive: true, mode: 0o700 })
        chmodSync(path, 0o700)
      },
      stat: (path) => {
        try {
          const stat = lstatSync(path)
          return { isFile: stat.isFile(), mode: stat.mode, size: stat.size }
        } catch {
          return undefined
        }
      },
      setMode: (path, mode) => chmodSync(path, mode),
      list: (dir) => {
        try {
          return readdirSync(dir)
        } catch {
          return []
        }
      },
      modifiedAt: (path) => {
        try {
          return statSync(path).mtimeMs
        } catch {
          return undefined
        }
      },
      rename: (from, to) => renameSync(from, to),
      replace: writeWhole,
    },
    nodeVersion: process.version,
    sha256: sha256File,
    readerDoctor: queryReaderDoctor,
    // The terminal is inherited, so a password prompt goes straight from the user to the program.
    interactive: (command, args, options = {}) =>
      new Promise((resolve) => {
        const child = spawn(command, [...args], {
          cwd: options.cwd ?? repoRoot,
          env: { ...process.env, ...options.env },
          stdio: "inherit",
        })
        child.once("exit", (code) => resolve(code ?? 1))
        child.once("error", () => resolve(127))
      }),
    onStopSignal: (handler) => {
      let called = false
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
        process.on(signal, () => {
          if (called) return
          called = true
          handler()
        })
    },
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }
  return stack
}
