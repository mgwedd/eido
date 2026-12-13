// Builds the Eido Helper (apps/helper, EventKit for Apple Calendar and Reminders), installs it,
// loads it as its own LaunchAgent (com.eido.eventkit-helper, #1263, ADR 0020) and prints the two
// gate settings that pin it (apps/helper/README.md, "Build and permission setup"). macOS credits a
// Calendars or Reminders grant to the process that runs, so the Helper runs under launchd and the
// gate reaches it over a socket in the stack's run directory; it never starts the Helper itself.
// Usage: node scripts/install-eventkit-helper.ts [absolute install directory]
//        node scripts/install-eventkit-helper.ts --authorize [absolute install directory]
// The directory defaults to the dev stack's, ~/Library/Application Support/eido-dev/helper.
// `--authorize` builds nothing: launchd runs the installed Helper's `--authorize` as a one-shot
// job, so macOS asks for, and records, the grant for eido-helper and not for this terminal.
// Re-run the install after every Helper change: the printed pin changes and the gate refuses the
// old one, and macOS ties the Calendars and Reminders grant to the exact binary.
import { execFile, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, userInfo } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import {
  authorizeEventKitHelper,
  eventKitHelperSocket,
  loadEventKitAgent,
  type AuthorizeResult,
  type EventKitAgentDeps,
} from "../infra/stack/eventkit-helper-agent.ts"

export type EventKitHelperInstall = { path: string; sha256: string }

export const HELPER_BINARY = "eido-helper"

/** The dev stack's install directory, the one apps/helper/README.md names. */
export function defaultInstallDir(home: string): string {
  return path.join(home, "Library/Application Support/eido-dev/helper")
}

/**
 * Copies `source` into `installDir` as `eido-helper`, mode 0500, and returns its location and
 * SHA-256. Refuses a relative directory and one that group or others can write: the gate refuses
 * such a Helper anyway (runner.ts), and the pin only covers the file at rest.
 */
export function installEventKitHelper(
  source: string,
  installDir: string
): EventKitHelperInstall {
  if (!path.isAbsolute(installDir))
    throw new Error("the install directory must be an absolute path")
  mkdirSync(installDir, { recursive: true, mode: 0o700 })
  if ((statSync(installDir).mode & 0o022) !== 0)
    throw new Error(
      "the install directory is writable by group or others; fix its mode first"
    )
  const target = path.join(installDir, HELPER_BINARY)
  // Copy beside the target and rename, so the gate never runs a half-written binary. A staged
  // copy left by an earlier failed run is read-only, so remove it first.
  const staged = `${target}.new`
  rmSync(staged, { force: true })
  copyFileSync(source, staged)
  chmodSync(staged, 0o500)
  renameSync(staged, target)
  const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex")
  return { path: target, sha256 }
}

/** The stack.env lines the gate reads. Quoted, because the default path has a space. */
export function pinLines(install: EventKitHelperInstall): string {
  return `EIDO_EVENTKIT_HELPER="${install.path}"\nEIDO_EVENTKIT_HELPER_SHA256=${install.sha256}`
}

type Env = Readonly<Record<string, string | undefined>>

/** The stack's directory: `EIDO_STACK_DIR`, else the dev stack's. */
export function stackDir(home: string, env: Env): string {
  return (
    env.EIDO_STACK_DIR ??
    path.join(home, "Library/Application Support/eido-dev")
  )
}

/** Where the stack keeps `stack.env`. */
export function stackEnvPath(home: string, env: Env): string {
  return path.join(stackDir(home, env), "stack.env")
}

/** The agent's socket: the path the stack gives the gate as `EIDO_EVENTKIT_HELPER_SOCKET`. */
export function agentSocket(home: string, env: Env): string {
  return eventKitHelperSocket(path.join(stackDir(home, env), "run"))
}

/** The steps printed after the pin lines. */
export function nextSteps(stackEnv: string): string {
  return [
    "",
    "The Helper's LaunchAgent (com.eido.eventkit-helper) is loaded and starts at every login.",
    "",
    "Next:",
    `1. Put the two lines above in ${stackEnv}, replacing any older ones.`,
    "2. Run: pnpm install:eventkit-helper --authorize, and allow eido-helper when macOS asks.",
    "3. Restart the stack, then run: pnpm stack:gate connect apple-eventkit",
  ].join("\n")
}

/** What `--authorize` prints: each grant, and what to do when one was refused. */
export function authorizeReport(result: AuthorizeResult): string {
  const line = (name: string, granted: boolean) =>
    `${name}: ${granted ? "allowed" : "refused"}`
  const lines = [
    line("Calendars", result.calendars),
    line("Reminders", result.reminders),
  ]
  if (!result.calendars || !result.reminders)
    lines.push(
      "Allow eido-helper in System Settings, Privacy & Security, Calendars and Reminders, then run connect again."
    )
  return lines.join("\n")
}

/** `[--authorize] [absolute install directory]`. */
export function parseArgs(args: readonly string[]): {
  authorize: boolean
  installDir: string | undefined
} {
  const authorize = args[0] === "--authorize"
  const rest = authorize ? args.slice(1) : args
  if (rest.length > 1 || rest[0]?.startsWith("-") === true)
    throw new Error(
      "usage: install-eventkit-helper.ts [--authorize] [absolute install directory]"
    )
  return { authorize, installDir: rest[0] }
}

const run: EventKitAgentDeps["exec"] = (command, args) =>
  new Promise((resolve) => {
    execFile(command, [...args], (error, stdout, stderr) => {
      if (error === null) resolve({ code: 0, stdout, stderr })
      else
        resolve({
          code: typeof error.code === "number" ? error.code : 127,
          stdout,
          stderr: stderr === "" ? error.message : stderr,
        })
    })
  })

function agentDeps(home: string): EventKitAgentDeps {
  return {
    uid: userInfo().uid,
    home,
    exec: run,
    files: {
      exists: existsSync,
      read: (file) =>
        existsSync(file) ? readFileSync(file, "utf8") : undefined,
      write: (file, text) => writeFileSync(file, text),
      remove: (file) => rmSync(file, { force: true }),
      ensurePrivateDir: (dir) => {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        chmodSync(dir, 0o700)
      },
    },
    now: Date.now,
    sleep: async (ms) => {
      await sleep(ms)
    },
  }
}

async function main(): Promise<void> {
  if (process.platform !== "darwin")
    throw new Error("the Eido Helper uses EventKit and builds on macOS only")
  const args = parseArgs(process.argv.slice(2))
  const home = homedir()
  const installDir = args.installDir ?? defaultInstallDir(home)
  const helper = path.join(installDir, HELPER_BINARY)
  if (args.authorize) {
    if (!existsSync(helper))
      throw new Error(
        `no Helper at ${helper}; run pnpm install:eventkit-helper first`
      )
    console.log(
      authorizeReport(await authorizeEventKitHelper(agentDeps(home), helper))
    )
    return
  }
  const root = path.resolve(import.meta.dirname, "..")
  const pkg = path.join(root, "apps/helper")
  const build = spawnSync(
    "swift",
    ["build", "--package-path", pkg, "-c", "release"],
    { stdio: "inherit" }
  )
  if (build.status !== 0) throw new Error("swift build failed")
  const install = installEventKitHelper(
    path.join(pkg, ".build/release", HELPER_BINARY),
    installDir
  )
  await loadEventKitAgent(agentDeps(home), {
    helper: install.path,
    socket: agentSocket(home, process.env),
  })
  console.log(pinLines(install))
  console.error(nextSteps(stackEnvPath(home, process.env)))
}

if (import.meta.main) {
  try {
    await main()
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
