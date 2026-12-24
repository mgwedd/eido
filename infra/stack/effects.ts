// The real effects for the stack CLI and the supervisor: child processes, signals, files, the
// clock and fetch. Each process runs in its own process group, so stop reaches the children it
// spawns too (node --watch's runner, core's scrubbed re-run, Next's server). No logic.
import { execFile, spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs"
import { homedir, uptime } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

import { sha256File } from "../llama/verify.ts"

import { appLayout } from "../update/layout.ts"
import { readUpdateState } from "../update/state.ts"
import { isPrebuilt } from "../update/version.ts"
import type { Deps } from "./cli.ts"
import { logDirOf, planeOf, platformOf, stackDirOf } from "./config.ts"
import { queryReaderDoctor } from "./messages-reader-client.ts"
import type { RunResult } from "./ports.ts"
import { processControl } from "./process-control.ts"
import { diskLogFile } from "./log-file.ts"
import { stackLog } from "./log-lines.ts"
import { publicRemote, remoteMainCommand } from "./update-check.ts"
import { webBuild } from "./web-build.ts"
import { stableNodePath } from "../node-path.ts"

const repoRoot = join(import.meta.dirname, "..", "..")

const resolveCommand = (command: string) => {
  if (process.platform === "win32" && command === "tailscale")
    return "tailscale.exe"
  return command
}

const exec = (command: string, args: readonly string[]) =>
  new Promise<RunResult>((resolve) => {
    execFile(resolveCommand(command), [...args], (error, stdout, stderr) => {
      if (error === null) resolve({ code: 0, stdout, stderr })
      // A numeric code is the program's exit status; anything else means it did not run.
      else if (typeof error.code === "number")
        resolve({ code: error.code, stdout, stderr })
      else resolve({ code: 127, stdout, stderr: error.message })
    })
  })

// `--import` takes a URL: a bare Windows path (`C:\…`) reads as an unknown `c:` scheme.
const tsHooks = pathToFileURL(join(repoRoot, "infra", "ts-hooks.ts")).href
const logPipe = join(repoRoot, "infra", "stack", "log-pipe.ts")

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
      exited: new Promise((resolve) => child.once("exit", resolve)),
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
    exited: new Promise((resolve) => child.once("exit", resolve)),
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

/** How long doctor waits for GitHub before it goes on without an answer. */
const REMOTE_TIMEOUT_MS = 4_000

const remoteMain: Deps["remoteMain"] = async () => {
  const origin = await exec("git", [
    "-C",
    repoRoot,
    "remote",
    "get-url",
    "origin",
  ])
  const url = origin.code === 0 ? publicRemote(origin.stdout) : undefined
  if (url === undefined) return undefined
  const { args, env } = remoteMainCommand(url)
  return await new Promise((resolve) => {
    execFile(
      "git",
      args,
      { timeout: REMOTE_TIMEOUT_MS, env: { ...process.env, ...env } },
      (error, stdout) =>
        resolve(
          error === null ? /^[0-9a-f]{40}(?=\s)/.exec(stdout)?.[0] : undefined
        )
    )
  })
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
  const prebuilt = isPrebuilt(repoRoot, layout.webEnv)
  return {
    platform,
    control,
    env,
    home: homedir(),
    repoRoot,
    nodePath: stableNodePath(),
    uid,
    prebuilt,
    updateTurn: () => update()?.turn ?? "go",
    updating: () => update()?.journal !== undefined,
    exec,
    build: () =>
      new Promise((resolve) => {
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
            stdio: "inherit",
            shell: !viaNode && process.platform === "win32",
          }
        )
        child.once("exit", (code) => resolve(code ?? 1))
        child.once("error", () => resolve(1))
      }),
    webBuild: webBuild(join(repoRoot, "apps", "web")),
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
    remoteMain,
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
    ask: async (question) => {
      const prompt = createInterface({
        input: process.stdin,
        output: process.stdout,
      })
      try {
        return await prompt.question(question)
      } finally {
        prompt.close()
      }
    },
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
}
