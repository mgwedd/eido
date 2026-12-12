import { tracedFetch } from "@/lib/traced-fetch"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import type {
  Diagnostics,
  LogSource,
  Probe,
  Setting,
} from "@/lib/dev-panel/diagnostics"
import { parseLog, type Service } from "@/lib/dev-panel/logs"

type Env = Readonly<Record<string, string | undefined>>

/** Most bytes read from the end of each log file. */
export const TAIL_BYTES = 64 * 1024

/** How long a loopback probe waits for an answer. */
export const PROBE_TIMEOUT_MS = 2000

/**
 * The settings the web process reads (lib/auth, proxy.ts, next.config.ts, this panel). Any
 * other `EIDO_*` name set in its environment is listed as well. Names only, never values.
 */
export const WEB_SETTINGS = [
  "AUTH0_DOMAIN",
  "EIDO_ASSISTANT_EMAILS",
  "EIDO_GATE_DATA_DIR",
  "EIDO_GATE_PHONE_HOST",
  "EIDO_GATE_PHONE_PORT",
  "EIDO_CORE_PORT",
  "EIDO_OWNER_EMAIL",
  "EIDO_STACK_DIR",
  "EIDO_STACK_LOG_DIR",
  "EIDO_TAILNET_HOST",
  "EIDO_WEB_ROLE_PRIVATE_KEY",
  "EIDO_WEB_SESSION_PUBLIC_KEY",
] as const

export function settingsPresence(env: Env): Setting[] {
  const names = new Set<string>(WEB_SETTINGS)
  for (const name of Object.keys(env))
    if (/^EIDO_[A-Z0-9_]+$/.test(name)) names.add(name)
  return [...names]
    .sort()
    .map((name) => ({ name, set: (env[name] ?? "") !== "" }))
}

/** The stack's directories, as infra/stack/config.ts `defaultDirs` and `buildStackConfig` place them. */
export function stackDirs(
  env: Env,
  platform: NodeJS.Platform,
  home: string
): Diagnostics["dirs"] {
  const given = (name: string): string | undefined => {
    const value = env[name]
    return value === undefined || value === "" ? undefined : value
  }
  let stack: string
  let logs: string
  if (platform === "darwin") {
    stack = join(home, "Library", "Application Support", "eido-dev")
    logs = join(home, "Library", "Logs", "eido-dev")
  } else if (platform === "win32") {
    stack = join(
      given("LOCALAPPDATA") ?? join(home, "AppData", "Local"),
      "eido-dev"
    )
    logs = join(stack, "logs")
  } else {
    stack = join(
      given("XDG_DATA_HOME") ?? join(home, ".local", "share"),
      "eido-dev"
    )
    logs = join(
      given("XDG_STATE_HOME") ?? join(home, ".local", "state"),
      "eido-dev",
      "logs"
    )
  }
  stack = given("EIDO_STACK_DIR") ?? stack
  logs = given("EIDO_STACK_LOG_DIR") ?? logs
  return {
    stack,
    logs,
    gateData: given("EIDO_GATE_DATA_DIR") ?? join(stack, "gate"),
  }
}

export type Tail =
  { state: "ok"; text: string } | { state: "missing" } | { state: "unreadable" }

/** The last `maxBytes` of a file, starting at a whole line. Never reads more than that. */
export async function readTail(
  path: string,
  maxBytes: number = TAIL_BYTES
): Promise<Tail> {
  let handle
  try {
    handle = await open(path, "r")
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null
    return code === "ENOENT" ? { state: "missing" } : { state: "unreadable" }
  }
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    let text = buffer.toString("utf8")
    if (length < size) {
      const newline = text.indexOf("\n")
      text = newline === -1 ? "" : text.slice(newline + 1)
    }
    return { state: "ok", text }
  } catch {
    return { state: "unreadable" }
  } finally {
    await handle.close()
  }
}

/** Status and latency of one loopback GET. The body is discarded unread. */
export async function probe(
  service: Probe["service"],
  url: string,
  fetchImpl: typeof fetch = tracedFetch,
  now: () => number = performance.now.bind(performance)
): Promise<Probe> {
  const started = now()
  try {
    const response = await fetchImpl(url, {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    await response.body?.cancel()
    return {
      service,
      url,
      state: "up",
      status: response.status,
      latencyMs: Math.round(now() - started),
    }
  } catch {
    return {
      service,
      url,
      state: "down",
      status: null,
      latencyMs: Math.round(now() - started),
    }
  }
}

export type CollectDeps = {
  env: Env
  platform: NodeJS.Platform
  home: string
  fetch: typeof fetch
  readTail: (path: string) => Promise<Tail>
  now: () => Date
}

const defaultDeps = (): CollectDeps => ({
  env: process.env,
  platform: process.platform,
  home: homedir(),
  fetch: tracedFetch,
  readTail: (path) => readTail(path),
  now: () => new Date(),
})

async function source(
  service: Service,
  file: string,
  read: CollectDeps["readTail"]
): Promise<LogSource> {
  const tail = await read(file)
  return tail.state === "ok"
    ? { service, file, state: "ok", rows: parseLog(service, tail.text) }
    : { service, file, state: tail.state, rows: [] }
}

/** Everything the panel's route answers with, read from this host. */
export async function collectDiagnostics(
  deps: CollectDeps = defaultDeps()
): Promise<Diagnostics> {
  const { env } = deps
  const dirs = stackDirs(env, deps.platform, deps.home)
  const gateHost = env["EIDO_GATE_PHONE_HOST"] || "127.0.0.1"
  const gatePort = env["EIDO_GATE_PHONE_PORT"] || "8791"
  const corePort = env["EIDO_CORE_PORT"] || "8789"
  const [gate, core, ...logs] = await Promise.all([
    probe("gate", `http://${gateHost}:${gatePort}/passkey/status`, deps.fetch),
    probe("core", `http://127.0.0.1:${corePort}/connectors/health`, deps.fetch),
    source("gate", join(dirs.gateData, "gate.log"), deps.readTail),
    source("core", join(dirs.logs, "core.log"), deps.readTail),
    source("web", join(dirs.logs, "web.log"), deps.readTail),
    source("supervisor", join(dirs.logs, "supervisor.log"), deps.readTail),
  ])
  return {
    generatedAt: deps.now().toISOString(),
    mode: "development",
    dirs,
    settings: settingsPresence(env),
    probes: [gate, core],
    logs,
  }
}
