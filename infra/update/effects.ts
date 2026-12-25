// The real Mac an update runs on: git, pnpm, launchd, the databases and eido's own processes. What
// is done and in which order is decided in run.ts. rehearsal.test.ts drives this same file against a
// small repository of its own, with real git, files, databases and processes.
import { spawn } from "node:child_process"
import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import { request } from "node:http"
import { join } from "node:path"

import { validateGateControlStatus } from "@eido/schemas"

import { LABEL as BACKUP_LABEL } from "../backup/plist.ts"
import { dataRoot } from "../llama/config.ts"
import {
  LABEL as LLAMA_LABEL,
  parsePrint,
  SMALL_LABEL as SMALL_LLAMA_LABEL,
} from "../llama/launchd.ts"
import { agentBootstrapArgs, agentLayout } from "../stack/agent.ts"
import {
  configFor,
  installAgent,
  isRunning,
  isStopped,
  pnpmCommand,
  portsOf,
  readAgentState,
  readRecord,
  stopAll,
  stopDepsOf,
  unloadAgent,
  writeAgentPlist,
  type Deps,
} from "../stack/cli.ts"
import { runFilePath } from "../stack/config.ts"
import { busyPorts } from "../stack/ports.ts"
import { answers } from "../stack/supervise.ts"
import { webBuild } from "../stack/web-build.ts"
import { pinnedBuild, repoint, withBuild, type AgentEntry } from "./agents.ts"
import { ANSWER_MS, MAX_ANSWER_BYTES, type Ask } from "./checks.ts"
import { createCommand } from "./command.ts"
import {
  databasePaths,
  DATABASES,
  databaseState,
  nothingDecided,
  restoreDatabase,
  roomForDatabases,
  saveDatabase,
  takeLock,
} from "./databases.ts"
import {
  installedVersion,
  look,
  makeApp,
  pointCurrent,
  readText,
  writeWhole,
} from "./files.ts"
import { formatHistory, stillKept, type History } from "./history.ts"
import { formatJournal } from "./journal.ts"
import {
  appProblem,
  isCommit,
  stableRoot,
  versionDir,
  versionOf,
  type AppLayout,
} from "./layout.ts"
import { MODEL_FILES } from "./notes.ts"
import { stillGood } from "./offer.ts"
import { UpdateFailure, type Mac } from "./run.ts"
import { createSource, ENGINE_FILE, type Source } from "./source.ts"
import { openElsewhere, stopStrays } from "./strays.ts"
import { databasesIn, MIGRATE_MS, TRIAL_LINE } from "./trial.ts"
import {
  adoptWebEnv,
  isBuilt,
  isFinished,
  hasParts,
  linkWebEnv,
  markBuilt,
  webSettings,
} from "./version.ts"

/** Room for one more version with its packages; the databases come on top. */
export const VERSION_BYTES = 6 * 1024 ** 3
const INSTALL_MS = 20 * 60_000
const BUILD_MS = 30 * 60_000
/** The gate and core each migrate, and the web app starts; their own limits come first. */
const TRIAL_MS = 2 * MIGRATE_MS + 5 * 60_000
const START_MS = 5 * 60_000
/** A git lock file older than any command of ours runs. */
const STALE_LOCK_MS = 15 * 60_000
/** A full disk, in what a command printed. */
const NO_ROOM = /ENOSPC|No space left|database or disk is full/i
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"]
const LOCK_FILE = "infra/model.lock"

/** GitHub's answer, up to a cap; undefined when it cannot be reached in time. */
export const askGitHub: Ask = async (url) => {
  let response: Response
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(ANSWER_MS),
      headers: { accept: "application/vnd.github+json", "user-agent": "eido" },
    })
  } catch {
    return undefined
  }
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of response.body ?? []) {
    const bytes = part as Uint8Array
    size += bytes.byteLength
    if (size > MAX_ANSWER_BYTES) throw new Error("GitHub's answer is too large")
    parts.push(bytes)
  }
  return {
    status: response.status,
    body: Buffer.concat(parts).toString("utf8"),
  }
}

/** The proxy and certificate settings a network that needs them has; nothing else of the shell. */
const NETWORK = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
] as const
const PERSON = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG"] as const

export function pick(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[]
): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = env[name]
      return value === undefined || value === "" ? [] : [[name, value]]
    })
  )
}

/** What a version is built with: none of eido's settings, and nothing that reports on the build. */
export const buildEnv = (
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> => ({
  ...pick(env, [...PERSON, ...NETWORK]),
  CI: "1",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  DO_NOT_TRACK: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  TURBO_TELEMETRY_DISABLED: "1",
})

const removeTree = (path: string): void =>
  rmSync(path, { recursive: true, force: true, maxRetries: 3 })

function clearStaleLocks(dir: string, now: number): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "objects") clearStaleLocks(path, now)
    } else if (
      entry.name.endsWith(".lock") &&
      now - statSync(path).mtimeMs > STALE_LOCK_MS
    )
      rmSync(path, { force: true })
  }
}

/** The mirror and its git, as the supervisor and the runner use it. */
export function realSource(
  layout: AppLayout,
  env: Readonly<Record<string, string | undefined>>
): Source {
  const run = createCommand()
  return createSource({
    run: (command, args, options) =>
      run(command, args, {
        ...options,
        env: { ...pick(env, NETWORK), ...options.env },
      }),
    layout,
    path: env["PATH"] ?? "",
    removeTree,
    clearStaleLocks: () => clearStaleLocks(layout.repo, Date.now()),
  })
}

/** Whether the disk of `dir` has too little room for an update; false when nobody can say. */
export function tooFull(
  stack: Pick<Deps, "freeBytes">,
  dir: string,
  databases: Readonly<Record<string, string>>
): boolean {
  const free = stack.freeBytes(dir)
  return (
    free !== undefined &&
    free < VERSION_BYTES + roomForDatabases(Object.values(databases))
  )
}

/**
 * Removes the copies of the databases that `history` does not name, and of those it names the ones
 * that go with every update; whether there were any.
 */
export function forgetCopies(
  layout: AppLayout,
  history: History,
  now: number
): boolean {
  if (!existsSync(layout.backup)) return false
  const kept = stillKept(history, now)
  const copies = readdirSync(layout.backup)
    .flatMap((name) =>
      kept.some(({ backup }) => backup === name)
        ? DATABASES.flatMap((database) =>
            database.brief === true
              ? join(layout.backup, name, `${database.name}.db`)
              : []
          )
        : join(layout.backup, name)
    )
    .filter((path) => existsSync(path))
  for (const path of copies) removeTree(path)
  return copies.length > 0
}

/** Removes the versions and copies `history` no longer keeps; whether there were any. */
export async function cleanVersions(
  layout: AppLayout,
  uid: number,
  history: History,
  now: number,
  prune: () => Promise<void>
): Promise<boolean> {
  if (!existsSync(layout.app)) return false
  const current = installedVersion(layout, uid)
  const copies = forgetCopies(layout, history, now)
  const kept = stillKept(history, now)
  const versions = readdirSync(layout.versions).filter(
    (name) =>
      isCommit(name) &&
      name !== current &&
      !kept.some(({ commit }) => commit === name)
  )
  for (const name of versions) removeTree(versionDir(layout, name))
  if (versions.length > 0) await prune()
  return versions.length > 0 || copies
}

/** The gate's control socket, asked whether its checkpoint holds; undefined when it does not answer. */
export const askCheckpoint = (
  socketPath: string
): Promise<boolean | undefined> =>
  new Promise((resolve) => {
    const nothing = () => resolve(undefined)
    const call = request(
      {
        socketPath,
        path: "/audit/control",
        signal: AbortSignal.timeout(5_000),
      },
      (response) => {
        let text = ""
        response.setEncoding("utf8")
        response.on("data", (chunk: string) => {
          text += chunk
        })
        response.on("error", nothing)
        response.on("end", () => {
          let value: unknown
          try {
            value = JSON.parse(text)
          } catch {
            return nothing()
          }
          const status = validateGateControlStatus(value)
          if (!status.ok) return nothing()
          resolve(
            !status.value.enforced ||
              status.value.denied === null ||
              // The trial verified it with these same databases; the owner has yet to unlock it.
              status.value.denied === "keychain_locked"
          )
        })
      }
    )
    call.on("error", nothing)
    call.end()
  })

export type MacOptions = {
  /** The stack CLI's effects, with stack.env applied. */
  stack: Deps
  layout: AppLayout
  uid: number
  signal: AbortSignal
}

export function realMac(options: MacOptions): Mac {
  const { stack, layout, uid } = options
  const env = stack.env
  const echo = (text: string) => process.stdout.write(text)
  const command = createCommand(echo)
  const source = realSource(layout, env)
  const config = () => configFor(stack, "prod", "localhost")
  const launchdUid = stack.platform === "darwin" ? stack.uid : undefined
  const plistOf = (label: string) =>
    join(stack.home, "Library", "LaunchAgents", `${label}.plist`)
  const stackPlist = agentLayout(stack.home).plistPath
  const hasAgent = () =>
    launchdUid !== undefined && stack.files.exists(stackPlist)

  /** Every setting and variable, for a command that is eido itself. */
  const eidoEnv = (): Record<string, string> =>
    pick(process.env, Object.keys(process.env))
  const runStack = (dir: string, args: string[], timeoutMs: number) =>
    command(
      stack.nodePath,
      [...NODE_FLAGS, join(dir, "infra", "stack", "bin.ts"), ...args],
      { cwd: dir, env: eidoEnv(), timeoutMs }
    )
  /** One step of making a version; it runs in the version's directory and nowhere else. */
  const must = async (
    why: "download_failed" | "build_failed",
    dir: string,
    { command: name, args }: { command: string; args: string[] },
    timeoutMs: number,
    commandEnv: Record<string, string>
  ): Promise<void> => {
    const run = await command(name, args, {
      cwd: dir,
      env: commandEnv,
      timeoutMs,
      signal: options.signal,
    })
    if (run.code === 0) return
    throw new UpdateFailure(
      NO_ROOM.test(run.stderr + run.stdout) ? "disk_full" : why,
      `${name} ${args.join(" ")} failed (exit ${String(run.code)})`
    )
  }

  /** What launchd may start while the update is not over: code that looks at the journal first. */
  const heldRoot = (): string => {
    const current = installedVersion(layout, uid)
    return current !== undefined &&
      existsSync(join(versionDir(layout, current), ENGINE_FILE))
      ? layout.current
      : stableRoot(stack.repoRoot)
  }

  const launchctl = (...args: string[]) => stack.exec("launchctl", args)
  /** Rewrites one agent's plist to `current`, and reloads it when `reload` says so of its job. */
  async function moveAgent(
    label: string,
    entry: AgentEntry,
    change: (plist: string) => string,
    reload: (state: string | undefined, moved: boolean) => boolean
  ): Promise<void> {
    if (launchdUid === undefined) return
    const path = plistOf(label)
    const plist = stack.files.read(path)
    if (plist === undefined) return
    const next = change(repoint(plist, entry, layout.current) ?? plist)
    if (next !== plist) stack.files.write(path, next)
    const target = `gui/${String(launchdUid)}/${label}`
    const job = await launchctl("print", target)
    if (job.code !== 0 || !reload(parsePrint(job.stdout).state, next !== plist))
      return
    stack.out(`update: restarting ${label}`)
    await launchctl("bootout", target)
    for (let tries = 0; tries < 10; tries++) {
      await stack.clock.sleep(1_000)
      const loaded = await launchctl(
        "bootstrap",
        `gui/${String(launchdUid)}`,
        path
      )
      if (loaded.code === 0) return
    }
    stack.out(
      `update: launchd did not take ${label} back; run its install again`
    )
  }

  return {
    now: () => stack.clock.now(),
    sleep: (ms) => stack.clock.sleep(ms),
    bootedAt: stack.bootedAt,
    signal: options.signal,
    out: stack.out,
    lock: () => {
      makeApp(layout)
      const problem = appProblem(layout, look, uid)
      if (problem !== undefined) throw new Error(problem)
      return takeLock(layout.lock)
    },
    keepAwake: () => {
      if (stack.platform !== "darwin") return
      const child = spawn(
        "/usr/bin/caffeinate",
        ["-i", "-w", String(process.pid)],
        { stdio: "ignore", detached: true }
      )
      child.on("error", () => undefined)
      child.unref()
    },
    journal: {
      read: () => readText(layout.journal),
      write: (journal) => writeWhole(layout.journal, formatJournal(journal)),
      remove: () => rmSync(layout.journal, { force: true }),
    },
    history: {
      read: () => readText(layout.history),
      write: (history) => writeWhole(layout.history, formatHistory(history)),
    },
    current: () => installedVersion(layout, uid),
    setCurrent: (commit) => pointCurrent(layout, commit),
    diskFull: () => tooFull(stack, layout.app, databasePaths(config())),
    withdrawn: async (journal) =>
      journal.kind === "app" && journal.from !== undefined
        ? await stillGood(
            source,
            askGitHub,
            journal.from,
            journal.commit,
            options.signal
          )
        : undefined,
    fetch: async ({ kind, commit, from, checkout }) => {
      // An approved commit comes from GitHub alone; its checkout only has the version before.
      if (kind === "app" && !(await source.has(commit))) return false
      if (checkout === undefined) return true
      adoptWebEnv(checkout, layout.webEnv)
      return await source.fetchFromCheckout(checkout, [
        commit,
        ...(from === undefined ? [] : [from]),
      ])
    },
    updatable: (commit) => source.updatable(commit),
    built: async (commit) =>
      isBuilt(versionDir(layout, commit), layout.webEnv) &&
      hasParts(versionDir(layout, commit)) &&
      (await source.problemWith(commit)) === undefined,
    whole: (commit) =>
      isFinished(versionDir(layout, commit)) &&
      hasParts(versionDir(layout, commit)),
    startable: (commit) => hasParts(versionDir(layout, commit)),
    add: async (commit) => {
      if (commit === installedVersion(layout, uid))
        throw new Error("the version that runs is never made again")
      await source.addVersion(commit, options.signal)
      linkWebEnv(versionDir(layout, commit), layout.webEnv)
    },
    build: async (commit) => {
      const dir = versionDir(layout, commit)
      const settings = webSettings(layout.webEnv)
      const pnpm = (...args: string[]) => pnpmCommand(stack, args)
      // Its own cache: nothing another version built ends up in this one.
      const own = {
        ...buildEnv(env),
        TURBO_CACHE_DIR: join(dir, ".turbo", "cache"),
      }
      await must(
        "download_failed",
        dir,
        pnpm("install", "--frozen-lockfile"),
        INSTALL_MS,
        own
      )
      await must(
        "build_failed",
        dir,
        pnpm("turbo", "run", "build"),
        BUILD_MS,
        own
      )
      const web = webBuild(join(dir, "apps", "web"))
      web.stage()
      web.swap()
      // Only where a model server is installed the way `llama fetch` does it.
      const servers = join(
        dataRoot(env, stack.home, process.platform),
        "llama.cpp"
      )
      const pinned = pinnedBuild(readText(join(dir, LOCK_FILE)))
      if (
        pinned !== undefined &&
        env["EIDO_LLAMA_SERVER_BIN"] === undefined &&
        existsSync(servers) &&
        !existsSync(join(servers, pinned))
      )
        await must(
          "download_failed",
          dir,
          {
            command: stack.nodePath,
            args: [
              ...NODE_FLAGS,
              join(dir, "infra", "llama", "bin.ts"),
              "fetch",
              "--build-only",
            ],
          },
          INSTALL_MS,
          eidoEnv()
        )
      // Thousands of small files: on the disk before the mark says that they are.
      await stack.exec("sync", [])
      markBuilt(dir, settings)
    },
    removeVersion: async (commit) => {
      removeTree(versionDir(layout, commit))
      await source.prune()
    },
    checkStart: async (commit) => {
      const run = await runStack(
        versionDir(layout, commit),
        ["trial", "--check"],
        START_MS
      )
      if (run.code === 0) return { databases: databasesIn(run.stdout) }
      return {
        problem:
          run.stderr.split("\n").find((line) => line.startsWith("FAIL")) ??
          "the new version's checks before a start failed",
        databases: {},
      }
    },
    stoppedByOwner: () => Promise.resolve(isStopped(stack)),
    unloadAgent: async () => {
      if (launchdUid === undefined) return
      await unloadAgent(stack, launchdUid)
      if (hasAgent()) writeAgentPlist({ ...stack, repoRoot: heldRoot() })
    },
    loadAgent: async () => {
      const loaded = async () => (await readAgentState(stack)).kind === "loaded"
      if (launchdUid === undefined || !hasAgent()) return false
      if (await loaded()) return true
      try {
        await installAgent({ ...stack, repoRoot: heldRoot() })
      } catch (error) {
        // Such as a full disk: the plist that is there is as good.
        stack.out(`update: ${String(error)}`)
        await launchctl(...agentBootstrapArgs(launchdUid, stackPlist))
      }
      return await loaded()
    },
    stopStack: async (databases) => {
      const base = config()
      await stopAll(stack, base, ["gate", "core", "web"])
      stack.files.remove(runFilePath(base, "heal.json"))
      await stopStrays(
        { ...stack, ...stopDepsOf(stack) },
        base,
        layout.versions,
        databases
      )
    },
    openElsewhere: (databases) => openElsewhere(stack.exec, databases),
    portsInUse: () => busyPorts(stack.exec, portsOf(config()), stack.platform),
    databases: () => databasePaths(config()),
    databaseState,
    nothingDecided,
    saveDatabase: (path, id, name) =>
      saveDatabase(path, join(layout.backup, id, `${name}.db`)),
    restoreDatabase: (was, id, name) =>
      restoreDatabase(was.path, join(layout.backup, id, `${name}.db`), was),
    trial: async (commit) => {
      const run = await runStack(
        versionDir(layout, commit),
        ["trial"],
        TRIAL_MS
      )
      if (run.code === 0) return undefined
      switch (TRIAL_LINE.exec(run.stdout)?.[1]) {
        case "database_failed":
          return "database_failed"
        case "did_not_answer":
          return "did_not_answer"
        default:
          return NO_ROOM.test(run.stderr + run.stdout)
            ? "disk_full"
            : "did_not_start"
      }
    },
    startStack: async (commit) => {
      // What an earlier start left written down says nothing about this one (`died`).
      stack.files.remove(runFilePath(config(), "start-failed"))
      // With the login agent, its supervisor starts eido, and launchd tries again when that fails.
      if (
        hasAgent() &&
        (await installAgent({ ...stack, repoRoot: layout.current })) === 0
      )
        return
      const run = await runStack(versionDir(layout, commit), ["boot"], START_MS)
      if (run.code !== 0)
        throw new UpdateFailure("did_not_start", "eido did not start")
    },
    answers: async (commit, verified) => {
      const base = config()
      // A version from before the stack wrote this down can only be going back.
      const started = stack.files.read(runFilePath(base, "running-commit"))
      if (verified && started?.trim() !== commit) return false
      for (const { healthUrl } of base.processes) {
        let status: number | undefined
        try {
          status = (await stack.fetch(healthUrl)).status
        } catch {
          return false
        }
        if (!answers(status)) return false
      }
      if (!verified) return true
      const control = base.processes.find((spec) => spec.name === "gate")?.env[
        "EIDO_GATE_CONTROL_SOCKET"
      ]
      return control !== undefined && (await askCheckpoint(control)) === true
    },
    died: async () => {
      const base = config()
      const failed = stack.files.read(runFilePath(base, "start-failed"))
      if (failed !== undefined && / exited with code /.test(failed))
        return failed.trim()
      for (const { name } of base.processes)
        if (
          readRecord(stack, base, name) !== undefined &&
          !(await isRunning(stack, base, name))
        )
          return name
      return undefined
    },
    forgetCopies: (history) =>
      void forgetCopies(layout, history, stack.clock.now()),
    repointAgents: async ({ from, commit }) => {
      const same = (plist: string) => plist
      await moveAgent(
        BACKUP_LABEL,
        "infra/backup/bin.ts",
        same,
        // A backup that runs now is left to end; launchd reads the new plist at the next login.
        (state, moved) => moved && state !== "running"
      )
      const changed =
        from !== undefined && (await source.differs(from, commit, MODEL_FILES))
      const old =
        from === undefined
          ? undefined
          : pinnedBuild(await source.file(from, LOCK_FILE, 1024 * 1024))
      const pinned = pinnedBuild(
        await source.file(commit, LOCK_FILE, 1024 * 1024)
      )
      for (const label of [LLAMA_LABEL, SMALL_LLAMA_LABEL])
        await moveAgent(
          label,
          "infra/llama/bin.ts",
          (plist) =>
            old === undefined || pinned === undefined || old === pinned
              ? plist
              : withBuild(plist, old, pinned),
          () => changed
        )
    },
    clean: async (history) => {
      await cleanVersions(layout, uid, history, stack.clock.now(), () =>
        source.prune()
      )
    },
  }
}

/** The version that runs: the installed one, else the commit the stack wrote down when it started. */
export const runningVersion = (
  layout: AppLayout,
  uid: number,
  runDir: string
): string | undefined => {
  const installed = installedVersion(layout, uid)
  if (installed !== undefined) return installed
  const started = readText(join(runDir, "running-commit"))?.trim()
  return started !== undefined && isCommit(started) ? started : undefined
}

/** The checkout this code runs from; undefined when it is an installed version. */
export const checkoutOf = (repoRoot: string): string | undefined =>
  versionOf(repoRoot) === undefined ? repoRoot : undefined
