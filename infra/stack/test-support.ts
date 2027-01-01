// The fake machine the CLI and supervisor tests share.
import { readFileSync } from "node:fs"

import type { Fact, StackUpdate } from "@eido/schemas"

import type { ServeConfig } from "../tailscale/serve-routes.ts"
import type { Turn } from "../update/journal.ts"
import type { Deps, LaunchOptions } from "./cli.ts"
import type { ProcessSpec } from "./config.ts"
import type { ReaderReply } from "./messages-reader-client.ts"
import type { RunResult } from "./ports.ts"
import type { FileStat } from "./settings.ts"

export const HOST = "node.example.ts.net"
export const STACK = "/home/u/Library/Application Support/eido-dev"
export const RUN = `${STACK}/run`
export const SETTINGS = `${STACK}/stack.env`
export const KEYCHAIN = "/home/u/Library/Keychains/eido/eido.keychain-db"
export const LLAMA_BIN = `${STACK}/llama.cpp/b11149/llama-server`
export const MODEL = `${STACK}/models/gemma-4-26B_q4_0-it.gguf`
export const SECRET = "client-secret-value-never-printed"
export const WEB_ENV = [
  "AUTH0_DOMAIN=tenant.example.invalid",
  "AUTH0_CLIENT_ID=abc",
  `AUTH0_CLIENT_SECRET=${SECRET}`,
  `AUTH0_SECRET=${SECRET}`,
  `APP_BASE_URL=http://localhost:3000,https://${HOST}:8443`,
  "EIDO_OWNER_EMAIL=owner@example.invalid",
].join("\n")
export const lockText = readFileSync(
  new URL("../model.lock", import.meta.url),
  "utf8"
)
export const gatePackageJson = readFileSync(
  new URL("../../packages/gate/package.json", import.meta.url),
  "utf8"
)

export const fixture = (name: string) =>
  readFileSync(
    new URL(`../tailscale/fixtures/${name}.json`, import.meta.url),
    "utf8"
  )
export const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" })

/** What launchd says of a plane daemon (#779): loaded and running, loaded and waiting, plist only, or neither. */
export type PlaneState = "running" | "waiting" | "not-loaded" | "missing"

export type Proc = {
  spec: ProcessSpec
  options: LaunchOptions
  pid: number
  alive: boolean
  exit: (code: number | null) => void
}

/**
 * A stand-in for a ready Mac: doctor's checks pass (node, node_modules, .env.local, an unlocked
 * keychain, the pinned llama build and model, llama /health), launched processes listen on their
 * port and answer their health check, lsof and ps report them, signals end them, and tailscale
 * keeps a serve config. `env` replaces the default environment, which names the keychain.
 */
export function world(
  options: {
    env?: Deps["env"]
    settings?: { text: string; mode?: number }
    serve?: ServeConfig
    foreign?: Record<number, string>
    failToStart?: string
    /** Core runs, and its health check answers 503 with this. */
    coreSays?: string
    buildCode?: number
    /** Copying the finished web build fails with this message, as it does on a full disk. */
    stageFails?: string
    /** The login agent's job exits with this code soon after launchd loads it. */
    agentExits?: number
    tailscaleDown?: boolean
    /** An update that is not over, and what it lets a start do. */
    updateTurn?: Turn
    /** This code is an installed version, built by an update. */
    prebuilt?: boolean
    /** The login agent is loaded in launchd at the start. */
    agentLoaded?: boolean
    /** launchctl answers bootstrap or bootout with this failure. */
    launchctlFails?: "bootstrap" | "bootout"
    /** After bootout, launchd still shows the job as loaded for this many prints, and refuses
     *  a bootstrap meanwhile, as it does while the old job is being torn down. */
    bootoutLag?: number
    /** What `git rev-parse HEAD` answers; without it git does not run. */
    head?: string
    uid?: number
    /** The gate reports a passkey on /passkey/status. */
    enrolled?: boolean
    /** The plane's LaunchDaemons as `launchctl print system/<label>` shows them; absent means missing. */
    plane?: Partial<Record<"gate" | "core" | "parser", PlaneState>>
    /** The HTTP status a running plane daemon's health URL answers; 200 when absent. */
    planeHealth?: Partial<Record<"gate" | "core", number>>
    /** What the Messages reader's socket answers to `doctor`; no socket when absent. */
    reader?: ReaderReply
    /** A passphrase for the keychain is stored in the login keychain. */
    stored?: boolean
    /** What the gate says of itself and core over its control socket; no answer when absent. */
    gateFacts?: readonly Fact[]
    /** The code the gate gives for enrolling a phone; none when absent. */
    enrolmentCode?: string
    /** How updates stand; a Mac that never looked when absent. */
    update?: Partial<StackUpdate>
    /** There are versions of eido that nothing needs any more. */
    oldVersions?: boolean
  } = {}
) {
  const procs: Proc[] = []
  const files = new Map<string, string>([
    ["/repo/package.json", JSON.stringify({ engines: { node: ">=24" } })],
    ["/repo/node_modules/.modules.yaml", ""],
    ["/repo/apps/web/.env.local", WEB_ENV],
    ["/repo/infra/model.lock", lockText],
    ["/repo/packages/gate/package.json", gatePackageJson],
    // The plane's app copy (infra/host/plane.ts), where split mode reads the gate's scripts.
    [
      "/Library/Application Support/Eido/app/packages/gate/package.json",
      gatePackageJson,
    ],
  ])
  const stats = new Map<string, FileStat>([
    [KEYCHAIN, { isFile: true, mode: 0o100600, size: 1 }],
    [MODEL, { isFile: true, mode: 0o100644, size: 14439363584 }],
  ])
  if (options.settings !== undefined) {
    files.set(SETTINGS, options.settings.text)
    stats.set(SETTINGS, {
      isFile: true,
      mode: options.settings.mode ?? 0o100600,
      size: options.settings.text.length,
    })
  }
  const modified = new Map<string, number>()
  const socketsAsked: string[] = []
  const interactive: {
    command: string
    args: readonly string[]
    options: unknown
  }[] = []
  const dirs: string[] = []
  const readerAsked: string[] = []
  const out: string[] = []
  const err: string[] = []
  const tailscaleCalls: string[] = []
  const serve: ServeConfig = structuredClone(options.serve ?? {})
  let builds = 0
  const webBuild: string[] = []
  let agentLoaded = options.agentLoaded === true
  let bootstrapped = false
  let agentPrints = 0
  let unloading = 0
  const launchctlCalls: string[] = []
  const planeLabels = {
    "com.eido.plane.gate": "gate",
    "com.eido.plane.core": "core",
    "com.eido.plane.parser": "parser",
  } as const
  for (const name of ["gate", "core", "parser"] as const)
    if (options.plane?.[name] === "not-loaded")
      files.set(`/Library/LaunchDaemons/com.eido.plane.${name}.plist`, "")
  const launchctl = (args: readonly string[]): RunResult => {
    launchctlCalls.push(args.join(" "))
    const [verb, target] = args
    if (verb === options.launchctlFails)
      return {
        code: 5,
        stdout: "",
        stderr: `${verb} failed: Input/output error`,
      }
    if (verb === "print" && target?.startsWith("system/") === true) {
      const label = target.slice("system/".length)
      const name =
        label in planeLabels
          ? planeLabels[label as keyof typeof planeLabels]
          : undefined
      const state = name === undefined ? undefined : options.plane?.[name]
      if (state === "running")
        return ok(
          `${target} = {\n\tstate = running\n\truns = 1\n\tpid = 4242\n}\n`
        )
      if (state === "waiting")
        return ok(
          `${target} = {\n\tstate = waiting\n\truns = 3\n\tlast exit code = 78\n}\n`
        )
      return { code: 113, stdout: "", stderr: "Could not find service" }
    }
    if (
      verb === "print" &&
      unloading > 0 &&
      target === "gui/501/com.eido.stack"
    ) {
      unloading--
      return ok("gui/501/com.eido.stack = {\n\tstate = exiting\n}\n")
    }
    // A job launchd has just loaded has run once and never exited, until its boot fails.
    if (
      verb === "print" &&
      bootstrapped &&
      target === "gui/501/com.eido.stack"
    ) {
      const exits = options.agentExits
      return ok(
        exits === undefined || ++agentPrints < 3
          ? `${target} = {\n\tstate = running\n\truns = 1\n\tpid = 778\n\tlast exit code = (never exited)\n}\n`
          : `${target} = {\n\tstate = spawn scheduled\n\truns = 1\n\tlast exit code = ${exits}\n}\n`
      )
    }
    if (verb === "print")
      return agentLoaded && target === "gui/501/com.eido.stack"
        ? ok(
            "gui/501/com.eido.stack = {\n\tstate = running\n\truns = 2\n\tpid = 777\n\tlast exit code = 1\n}\n"
          )
        : {
            code: 113,
            stdout: "",
            stderr: `Could not find service in domain`,
          }
    if (verb === "bootstrap") {
      if (unloading > 0) {
        unloading--
        return {
          code: 5,
          stdout: "",
          stderr: "Bootstrap failed: 5: Input/output error",
        }
      }
      agentLoaded = true
      bootstrapped = true
      agentPrints = 0
      return ok()
    }
    if (verb === "bootout") {
      agentLoaded = false
      bootstrapped = false
      unloading = options.bootoutLag ?? 0
      return ok()
    }
    return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
  }
  let stopHandler: (() => void) | undefined
  let nextPid = 1000
  let now = 0

  const listening = (port: number) => {
    const foreign = options.foreign?.[port]
    if (foreign !== undefined) return foreign
    const proc = procs.find((p) => p.alive && p.spec.port === port)
    return proc === undefined ? "" : `p${proc.pid}\ncnode\n`
  }

  const tailscale = (args: readonly string[]): RunResult => {
    const line = args.join(" ")
    tailscaleCalls.push(line)
    if (options.tailscaleDown === true)
      return {
        code: 1,
        stdout: "",
        stderr: "failed to connect to local tailscaled",
      }
    if (line === "status --json") return ok(fixture("status"))
    if (line === "serve status --json" || line === "funnel status --json")
      return ok(JSON.stringify(serve))
    const [, , https, setPath, target] = args
    if (
      args[0] === "serve" &&
      https !== undefined &&
      setPath !== undefined &&
      target !== undefined
    ) {
      const port = https.replace("--https=", "")
      serve.TCP = { ...serve.TCP, [port]: { HTTPS: true } }
      const web = (serve.Web ??= {})
      const handlers = ((web[`${HOST}:${port}`] ??= {}).Handlers ??= {})
      handlers[setPath.replace("--set-path=", "")] = { Proxy: target }
      return ok()
    }
    return { code: 1, stdout: "", stderr: `unexpected: ${line}` }
  }

  const deps: Deps = {
    platform: "darwin",
    env: options.env ?? { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN },
    home: "/home/u",
    repoRoot: "/repo",
    nodePath: "/bin/node",
    uid: "uid" in options ? options.uid : 501,
    exec: (command, args) => {
      if (command === "launchctl") return Promise.resolve(launchctl(args))
      if (command === "git" && options.head !== undefined)
        return Promise.resolve(ok(`${options.head}\n`))
      if (command === "lsof") {
        const port = Number(args[1]?.replace("-iTCP:", ""))
        const stdout = listening(port)
        return Promise.resolve({
          code: stdout === "" ? 1 : 0,
          stdout,
          stderr: "",
        })
      }
      if (command === "ps") {
        const proc = procs.find((p) => p.alive && String(p.pid) === args.at(-1))
        // Each process leads its own group.
        if (proc !== undefined && args[1] === "pgid=")
          return Promise.resolve(ok(`${proc.pid}\n`))
        return Promise.resolve(
          proc === undefined
            ? { code: 1, stdout: "", stderr: "" }
            : ok(`/bin/node ${proc.spec.args.join(" ")}\n`)
        )
      }
      if (command === "tailscale" || command === "tailscale.exe")
        return Promise.resolve(tailscale(args))
      if (command === "security" && args[0] === "show-keychain-info")
        return Promise.resolve(ok())
      if (command === "security" && args[0] === "find-generic-password")
        return Promise.resolve(
          options.stored === true
            ? ok()
            : { code: 44, stdout: "", stderr: "item could not be found" }
        )
      if (command === LLAMA_BIN && args[0] === "--version")
        return Promise.resolve({
          code: 0,
          stdout: "",
          stderr: "version: 0.5.0-dev (build 11149, commit d2e54583c)",
        })
      return Promise.resolve({ code: 127, stdout: "", stderr: `no ${command}` })
    },
    build: () => {
      builds++
      return Promise.resolve(options.buildCode ?? 0)
    },
    webBuild: {
      stage: () => {
        if (options.stageFails !== undefined)
          throw new Error(options.stageFails)
        webBuild.push("stage")
      },
      swap: () => webBuild.push("swap"),
    },
    prebuilt: () => options.prebuilt ?? false,
    updateTurn: () => options.updateTurn ?? "go",
    updating: () => options.updateTurn !== undefined,
    replacing: () => false,
    bootedAt: () => 0,
    freeBytes: () => 100 * 1024 ** 3,
    totalMemory: 36 * 1024 ** 3,
    cleanVersions: () => Promise.resolve(options.oldVersions === true),
    update: () =>
      Promise.resolve({ daily: false, looking: false, ...options.update }),
    greeting: () => Promise.reject(new Error("ECONNREFUSED")),
    helperSource: () => undefined,
    gateFacts: (socketPath) => {
      socketsAsked.push(socketPath)
      return Promise.resolve(options.gateFacts)
    },
    enrolmentCode: () =>
      Promise.resolve(
        options.enrolmentCode === undefined
          ? undefined
          : { code: options.enrolmentCode, expiresAt: "2026-01-01T00:10:00Z" }
      ),
    launch: (spec, launchOptions) => {
      let exit: (code: number | null) => void = () => undefined
      const exited = new Promise<number | null>((resolve) => {
        exit = resolve
      })
      const proc: Proc = {
        spec,
        options: launchOptions,
        pid: nextPid++,
        alive: true,
        exit,
      }
      proc.exit = (code) => {
        proc.alive = false
        exit(code)
      }
      procs.push(proc)
      if (spec.name === options.failToStart) proc.exit(1)
      else if (spec.name === "gate")
        files.set(`${RUN}/gate-data-plane.sock`, "")
      return { pid: proc.pid, exited }
    },
    fetch: (url) => {
      if (url === "http://127.0.0.1:8080/health")
        return Promise.resolve(new Response(null, { status: 200 }))
      for (const [name, port, path] of [
        ["gate", 8791, "/passkey/status"],
        ["core", 8789, "/healthz"],
      ] as const)
        if (
          options.plane !== undefined &&
          url === `http://127.0.0.1:${port}${path}`
        )
          return options.plane[name] === "running"
            ? Promise.resolve(
                new Response(null, {
                  status: options.planeHealth?.[name] ?? 200,
                })
              )
            : Promise.reject(new Error("ECONNREFUSED"))
      const proc = procs.find((p) => p.alive && p.spec.healthUrl === url)
      if (proc === undefined) return Promise.reject(new Error("ECONNREFUSED"))
      if (proc.spec.name === "gate")
        return Promise.resolve(
          new Response(
            JSON.stringify({
              enrolled: options.enrolled === true,
              revoked: false,
              sessionExpiresAt: null,
            })
          )
        )
      if (proc.spec.name === "core" && options.coreSays !== undefined)
        return Promise.resolve(
          Response.json(
            { error: { code: "gate_unavailable", message: options.coreSays } },
            { status: 503 }
          )
        )
      return Promise.resolve(
        new Response(null, { status: proc.spec.name === "web" ? 204 : 200 })
      )
    },
    clock: {
      now: () => now,
      sleep: (ms) => {
        now += ms
        return Promise.resolve()
      },
    },
    signalGroup: (pid) => {
      procs.find((p) => p.pid === pid && p.alive)?.exit(null)
    },
    groupAlive: (pid) => procs.some((p) => p.pid === pid && p.alive),
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path),
      write: (path, text) => {
        files.set(path, text)
        stats.set(path, { isFile: true, mode: 0o100600, size: text.length })
      },
      remove: (path) => {
        files.delete(path)
        stats.delete(path)
      },
      ensurePrivateDir: (path) => dirs.push(path),
      stat: (path) => stats.get(path),
      setMode: (path, mode) => {
        const stat = stats.get(path)
        if (stat !== undefined)
          stats.set(path, { ...stat, mode: (stat.mode & ~0o777) | mode })
      },
      list: (dir) =>
        [...files.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1))
          .filter((name) => !name.includes("/")),
      modifiedAt: (path) => modified.get(path),
      rename: (from, to) => {
        const text = files.get(from)
        const stat = stats.get(from)
        files.delete(from)
        stats.delete(from)
        if (text !== undefined) files.set(to, text)
        if (stat !== undefined) stats.set(to, stat)
      },
      replace: (path, text) => {
        files.set(path, text)
        stats.set(path, { isFile: true, mode: 0o100600, size: text.length })
      },
    },
    nodeVersion: "v24.3.0",
    sha256: () =>
      Promise.resolve(
        "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d"
      ),
    readerDoctor: (socketPath) => {
      readerAsked.push(socketPath)
      return Promise.resolve(options.reader ?? { kind: "absent" })
    },
    interactive: (command, args, runOptions) => {
      interactive.push({ command, args, options: runOptions })
      return Promise.resolve(0)
    },
    onStopSignal: (handler) => {
      stopHandler = handler
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }
  return {
    deps,
    procs,
    files,
    stats,
    modified,
    socketsAsked,
    interactive,
    dirs,
    readerAsked,
    out,
    err,
    serve,
    tailscaleCalls,
    launchctlCalls,
    agentLoaded: () => agentLoaded,
    builds: () => builds,
    webBuild,
    stop: () => stopHandler?.(),
    hasStopHandler: () => stopHandler !== undefined,
  }
}
