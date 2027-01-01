// A made-up Mac for the checks: `installed()` is an install of some months with everything
// connected, `fresh()` is a Mac where nobody has started, and a test changes the one thing it is
// about. Everything the checks may ask is answered from the tables here; nothing real is asked.
import { readFileSync } from "node:fs"

import { FEATURES, problems, type Fact, type StackUpdate } from "@eido/schemas"

import { buildBackupConfig } from "../../backup/config.ts"
import { renderPlist } from "../../backup/plist.ts"
import { buildPlist as bridgePlist } from "../../bridge/plist.ts"
import { shortcutLayout, shortcutPlist } from "../../tailscale/shortcut.ts"
import { buildAgentPlist } from "../agent.ts"
import { storedProbeArgs } from "../keychain-unlock.ts"
import type { ReaderReply } from "../messages-reader-client.ts"
import type { RunResult } from "../ports.ts"
import type { FileStat } from "../settings.ts"
import { hostFacts, type HostFacts } from "./index.ts"
import type { HostOptions, HostProbe } from "./probe.ts"

export const HOME = "/home/u"
export const STACK = `${HOME}/Library/Application Support/eido-dev`
export const RUN = `${STACK}/run`
export const AGENTS = `${HOME}/Library/LaunchAgents`
export const KEYCHAIN = `${HOME}/Library/Keychains/eido/eido.keychain-db`
export const HELPER = `${STACK}/helper/eido-helper`
export const FILE_HELPER = `${STACK}/file-helper/eido-file-helper`
export const READER = `${STACK}/messages-reader/eido-messages-reader`
export const BRIDGE =
  "/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge"
export const RESTIC = "/opt/homebrew/bin/restic"
export const STAMP = `${HOME}/Library/Logs/eido/backup-last-success`
export const LLAMA = `${STACK}/llama.cpp/b11149/llama-server`
export const MODEL = `${STACK}/models/gemma-4-26B_q4_0-it.gguf`
const BREW_TAILSCALE = "/opt/homebrew/opt/tailscale/bin/tailscale"
const RELAY = "http://127.0.0.1:23917"
const HOST = "node.example.ts.net"
/** January 15th 2026, noon. */
export const NOW = Date.UTC(2026, 0, 15, 12)
export const DAY = 24 * 60 * 60_000
export const SOURCE = "5".repeat(64)
export const PIN = "1".repeat(64)

const repoFile = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

export const ok = (stdout = "", stderr = ""): RunResult => ({
  code: 0,
  stdout,
  stderr,
})
const notFound = (command: string): RunResult => ({
  code: 127,
  stdout: "",
  stderr: `spawn ${command} ENOENT`,
})
export const reply = (body: unknown): ReaderReply => ({ kind: "reply", body })

export type FakeMac = ReturnType<typeof fresh>

/** A Mac with macOS, Node and Tailscale's name for it, and nothing of eido but the checkout. */
export function fresh() {
  const files = new Map<string, string>([
    ["/repo/package.json", JSON.stringify({ engines: { node: ">=24" } })],
    ["/repo/infra/model.lock", repoFile("model.lock")],
    ["/repo/pnpm-lock.yaml", "lock 2"],
    [HOME, ""],
    ["/bin/node", ""],
  ])
  const stats = new Map<string, FileStat>()
  const modified = new Map<string, number>()
  const hashes = new Map<string, string>()
  /** What a command line answers; a command that is not here is not installed. */
  const runs = new Map<string, RunResult>([
    ["fdesetup status", ok("FileVault is Off.\n")],
  ])
  /** Command lines that never answer. */
  const hangs = new Set<string>()
  /** launchd's word for each loaded job in the owner's domain. */
  const jobs = new Map<string, string>()
  /** What each address answers; an address that is not here refuses the connection. */
  const web = new Map<string, number>()
  const listeners = new Map<number, string>()
  /** Running processes by pid. */
  const processes = new Map<number, string>()
  const mac = {
    files,
    stats,
    modified,
    hashes,
    runs,
    hangs,
    jobs,
    web,
    listeners,
    processes,
    calls: [] as string[],
    free: (200 * 1024 ** 3) as number | undefined,
    imap: undefined as string | undefined,
    reader: { kind: "absent" } as ReaderReply,
    update: { daily: false, looking: false } as StackUpdate,
  }
  const answer = (command: string, args: readonly string[]): RunResult => {
    const line = [command, ...args].join(" ")
    const known = runs.get(line)
    if (known !== undefined) return known
    if (command === "launchctl" && args[0] === "print") {
      const state = jobs.get(args[1]?.split("/").at(-1) ?? "")
      return state === undefined
        ? { code: 113, stdout: "", stderr: "Could not find service" }
        : ok(`${args[1]} = {\n\tstate = ${state}\n}\n`)
    }
    if (command === "lsof") {
      const out = listeners.get(Number(args[1]?.replace("-iTCP:", "")))
      return { code: out === undefined ? 1 : 0, stdout: out ?? "", stderr: "" }
    }
    if (command === "ps" && args[0] === "-axo")
      return ok(
        [...processes].map(([pid, text]) => `${pid} 1 ${text}`).join("\n")
      )
    if (command === "ps") {
      const pid = Number(args.at(-1))
      const text = processes.get(pid)
      if (text === undefined) return { code: 1, stdout: "", stderr: "" }
      return ok(args[1] === "pgid=" ? `${pid}\n` : `${text}\n`)
    }
    if (command === "security")
      return { code: 44, stdout: "", stderr: "could not be found" }
    return notFound(command)
  }
  const probe: HostProbe = {
    platform: "darwin",
    env: {},
    home: HOME,
    uid: 501,
    repoRoot: "/repo",
    nodeVersion: "v24.3.0",
    exec: (command, args) => {
      const line = [command, ...args].join(" ")
      mac.calls.push(line)
      return hangs.has(command)
        ? new Promise(() => undefined)
        : Promise.resolve(answer(command, args))
    },
    fetch: (url) => {
      const status = web.get(url)
      return status === undefined
        ? Promise.reject(new Error("ECONNREFUSED"))
        : Promise.resolve(new Response(null, { status }))
    },
    files: {
      exists: (path) => files.has(path) || stats.has(path),
      read: (path) => files.get(path),
      stat: (path) => stats.get(path),
      list: (dir) =>
        [...files.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1)),
      modifiedAt: (path) => modified.get(path),
    },
    sha256: (path) => Promise.resolve(hashes.get(path) ?? "0".repeat(64)),
    now: () => NOW,
    readerDoctor: () => Promise.resolve(mac.reader),
    freeBytes: () => mac.free,
    totalMemory: 36 * 1024 ** 3,
    greeting: () =>
      mac.imap === undefined
        ? Promise.reject(new Error("ECONNREFUSED"))
        : Promise.resolve(mac.imap),
    update: () => Promise.resolve(mac.update),
    helperSource: () => SOURCE,
  }
  return Object.assign(mac, { probe })
}

/** Tailscale's own answer, signed in, with a key good for months. */
export const tailscale = (
  change: Record<string, unknown> = {},
  self: Record<string, unknown> = {}
): RunResult =>
  ok(
    JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: `${HOST}.`,
        KeyExpiry: new Date(NOW + 100 * DAY).toISOString(),
        ...self,
      },
      CurrentTailnet: { MagicDNSEnabled: true },
      CertDomains: [HOST],
      ...change,
    })
  )

/** The first part of a setup: the parts, the keychain, Tailscale and the program for the model. */
export function halfDone() {
  const mac = fresh()
  mac.files.set("/repo/node_modules/.modules.yaml", "")
  mac.files.set("/repo/node_modules/.pnpm/lock.yaml", "lock 2")
  mac.stats.set(KEYCHAIN, { isFile: true, mode: 0o100600, size: 1 })
  mac.runs.set(storedLine, ok())
  mac.runs.set(infoLine, ok("", `Keychain "${KEYCHAIN}" no-timeout\n`))
  mac.probe.env = { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN }
  mac.runs.set("tailscale status --json", tailscale())
  mac.runs.set("tailscale serve status --json", ok("{}"))
  mac.runs.set("tailscale funnel status --json", ok("{}"))
  mac.runs.set(
    `${LLAMA} --version`,
    ok("", "version: 0.5.0-dev (build 11149, commit d2e54583c)")
  )
  return mac
}

/** How `security` is asked whether a passphrase is stored, and how the keychain locks. */
export const storedLine = `security ${storedProbeArgs(HOME, KEYCHAIN).join(" ")}`
export const infoLine = `security show-keychain-info ${KEYCHAIN}`

// The parts as config.ts starts them: each one's port, and a command line with its marker.
const PORTS = { gate: 8791, core: 8789, web: 3000 } as const
const MARKERS = { gate: "src/main.ts", core: "src/main.ts", web: "next" }
export type Part = keyof typeof PORTS

/** `name` runs under `pid`, as its pid file and lsof say. */
function run(mac: FakeMac, name: Part, pid: number) {
  mac.files.set(
    `${RUN}/${name}.pid`,
    JSON.stringify({
      name,
      pid,
      marker: MARKERS[name],
      mode: "prod",
      startedAt: NOW - DAY,
    })
  )
  mac.processes.set(pid, `/bin/node ${MARKERS[name]}`)
  mac.listeners.set(PORTS[name], `p${pid}\ncnode\nn127.0.0.1:${PORTS[name]}\n`)
}

const PIDS = { gate: 101, core: 102, web: 103 } as const
/** The process is gone and left its pid file, as after a crash. */
export function crash(mac: FakeMac, ...names: Part[]) {
  for (const name of names) {
    mac.processes.delete(PIDS[name])
    mac.listeners.delete(PORTS[name])
  }
}
/** Stopped on purpose: the pid file is gone too. */
export function stop(mac: FakeMac, ...names: Part[]) {
  crash(mac, ...names)
  for (const name of names) mac.files.delete(`${RUN}/${name}.pid`)
}

/** Everything set up long ago, all of it working. */
export function installed() {
  const mac = halfDone()
  const { files, runs, jobs, web, stats, modified, hashes } = mac
  runs.set("fdesetup status", ok("FileVault is On.\n"))
  mac.probe.env = {
    ...mac.probe.env,
    EIDO_EVENTKIT_HELPER: HELPER,
    EIDO_EVENTKIT_HELPER_SHA256: PIN,
    EIDO_FILE_HELPER_PATH: FILE_HELPER,
    EIDO_FILE_HELPER_SHA256: PIN,
    EIDO_BRIDGE_USERNAME: "owner@example.com",
    EIDO_PROTON_USERNAME: "owner@example.com",
    EIDO_BRIDGE_HOST: "127.0.0.1",
    EIDO_BRIDGE_IMAP_PORT: "1143",
    EIDO_BRIDGE_SMTP_PORT: "1025",
    EIDO_BRIDGE_CERT_PATH: `${STACK}/bridge-cert.pem`,
    EIDO_BRIDGE_CERT_SHA256: PIN,
    EIDO_ASSISTANT_RELAY_URL: RELAY,
    EIDO_UPDATE_CHECK: "1",
  }
  for (const name of ["gate", "core", "web"] as const)
    run(mac, name, PIDS[name])
  runs.set(
    "tailscale serve status --json",
    ok(repoFile("tailscale/fixtures/eido-only.json"))
  )
  files.set(
    `${AGENTS}/com.eido.stack.plist`,
    buildAgentPlist({
      home: HOME,
      node: "/bin/node",
      repoRoot: "/repo",
      env: {},
    })
  )
  files.set("/repo/infra/stack/supervisor-main.ts", "")
  files.set("/repo/infra/ts-hooks.ts", "")
  jobs.set("com.eido.stack", "running")

  files.set(`${AGENTS}/com.eido.llama-server.plist`, "")
  stats.set(MODEL, { isFile: true, mode: 0o100644, size: 14439363584 })
  hashes.set(
    MODEL,
    "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d"
  )
  web.set("http://127.0.0.1:8080/health", 200)

  for (const binary of [HELPER, FILE_HELPER, READER]) {
    files.set(binary, "")
    files.set(`${binary}.source`, `${SOURCE}\n`)
    modified.set(binary, NOW - 30 * DAY)
    hashes.set(binary, PIN)
  }
  jobs.set("com.eido.eventkit-helper", "running")
  files.set(`${AGENTS}/com.eido.messages.reader.plist`, "")
  mac.reader = reply({
    ok: true,
    result: {
      fullDiskAccess: true,
      counts: { chats: 12, messages: 3456, handles: 7, attachments: 89 },
      contacts: "granted",
    },
  })
  runs.set(
    `df -P ${STACK}/gate`,
    ok(
      "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1 1 1 91% /System/Volumes/Data\n"
    )
  )
  files.set(`${STACK}/gate`, "")
  runs.set(
    "mount",
    ok("/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled)\n")
  )

  files.set(BRIDGE, "")
  files.set(
    `${AGENTS}/com.eido.proton-bridge.plist`,
    bridgePlist({ bridgePath: BRIDGE, home: HOME })
  )
  files.set(`${STACK}/bridge-cert.pem`, "")
  jobs.set("com.eido.proton-bridge", "running")
  mac.processes.set(200, `${BRIDGE} --cli --noninteractive`)
  mac.imap = "* OK Proton Mail Bridge\r\n"

  web.set(`${RELAY}/agent/poll`, 401)

  files.set(RESTIC, "")
  runs.set("security find-generic-password -s eido-backup -a restic", ok())
  files.set(
    `${AGENTS}/com.eido.backup.plist`,
    renderPlist({
      config: buildBackupConfig({
        env: { EIDO_BACKUP_REPO: "/Volumes/EidoBackup/restic" },
        home: HOME,
        repoRoot: "/repo",
      }),
      env: {},
      home: HOME,
      nodePath: "/bin/node",
      binPath: "/repo/infra/backup/bin.ts",
    })
  )
  files.set("/repo/infra/backup/bin.ts", "")
  files.set("/Volumes/EidoBackup", "")
  files.set("/Volumes/EidoBackup/restic/config", "")
  jobs.set("com.eido.backup", "waiting")
  files.set(STAMP, new Date(NOW - 10 * 60 * 60_000).toISOString())

  const shortcut = shortcutLayout(HOME)
  files.set(shortcut.plist, shortcutPlist("/x/tailscaled", shortcut))
  files.set(BREW_TAILSCALE, "")
  shortAddress(mac)

  mac.update = {
    daily: true,
    looking: false,
    running: { commit: "a".repeat(40) },
    lookedAt: new Date(NOW - 60_000).toISOString(),
  }
  return mac
}

/** The short address's own Tailscale: its state, and where it leads. */
export function shortAddress(
  mac: FakeMac,
  options: { status?: RunResult; to?: string } = {}
) {
  const cli = `${BREW_TAILSCALE} --socket=${shortcutLayout(HOME).socket}`
  mac.runs.set(`${cli} status --json`, options.status ?? tailscale())
  const to = options.to ?? `https://${HOST}:8443\${REQUEST_URI}`
  mac.runs.set(
    `${cli} serve status --json`,
    ok(
      JSON.stringify({
        Web: {
          "eido.example.ts.net:443": { Handlers: { "/": { Redirect: to } } },
        },
      })
    )
  )
}

export async function look(
  mac: FakeMac,
  options: Partial<HostOptions> = {},
  unreadable?: Error
): Promise<HostFacts & { facts: Fact[]; codes: string[]; says: string[] }> {
  const host = await hostFacts(
    mac.probe,
    { serve: true, kind: "full", ...options },
    unreadable
  )
  const facts = host.found.map(({ fact }) => fact)
  const shown = problems(FEATURES, facts)
  return {
    ...host,
    facts,
    /** The problems in the order the doctor shows them. */
    codes: shown.map(({ check, code }) => `${check} ${code}`),
    says: shown.map(({ says }) => says),
  }
}
