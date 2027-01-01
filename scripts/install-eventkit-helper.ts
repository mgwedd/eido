// Builds the Eido Helper (apps/helper, EventKit for Apple Calendar and Reminders), installs it,
// loads it as its own LaunchAgent (com.eido.eventkit-helper, #1263, ADR 0020), pins it in the stack's
// settings and has macOS ask for access (apps/helper/README.md, "Build and permission setup"). macOS
// credits a Calendars or Reminders grant to the process that runs, so the Helper runs under launchd
// and the gate reaches it over a socket in the stack's run directory; it never starts the Helper.
// Usage: pnpm install:eventkit-helper [absolute install directory]
//        pnpm install:eventkit-helper --authorize [absolute install directory]
// The directory defaults to the dev stack's, ~/Library/Application Support/eido-dev/helper.
// `--authorize` only asks macOS again: launchd runs the installed Helper's `--authorize` as a
// one-shot job, so the grant is recorded for eido-helper and not for this terminal.
// Re-run the install after every Helper change: the gate refuses a Helper that is not the pinned
// one, and macOS ties the Calendars and Reminders grant to the exact binary.
import { execFile, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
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
import { stackEffects } from "../infra/stack/effects.ts"
import { recordHelperSource } from "../infra/stack/helper-source.ts"
import {
  pinHelper,
  pinnedSettings,
  placeBinary,
  sourceRoot,
  stackCommand,
  type StackHere,
} from "./helper-install.ts"

export type EventKitHelperInstall = { path: string; sha256: string }

export const HELPER_BINARY = "eido-helper"

/** The dev stack's install directory, the one apps/helper/README.md names. */
export function defaultInstallDir(home: string): string {
  return path.join(home, "Library/Application Support/eido-dev/helper")
}

/**
 * Copies `source` into `installDir` as `eido-helper`, mode 0500, and returns its location and
 * SHA-256. Refuses a relative directory and one that group or others can write: the gate refuses
 * such a Helper anyway (runner.ts), and the pin only covers the file at rest. When `pin` throws, the
 * Helper from before is back.
 */
export function installEventKitHelper(
  source: string,
  installDir: string,
  pin: (install: EventKitHelperInstall) => void = () => undefined
): EventKitHelperInstall {
  if (!path.isAbsolute(installDir))
    throw new Error("the install directory must be an absolute path")
  mkdirSync(installDir, { recursive: true, mode: 0o700 })
  if ((statSync(installDir).mode & 0o022) !== 0)
    throw new Error(
      "the install directory is writable by group or others; fix its mode first"
    )
  const target = path.join(installDir, HELPER_BINARY)
  const sha256 = createHash("sha256").update(readFileSync(source)).digest("hex")
  const install = { path: target, sha256 }
  placeBinary(source, target, 0o500, () => pin(install))
  return install
}

export const pins = (
  install: EventKitHelperInstall
): Record<string, string> => ({
  EIDO_EVENTKIT_HELPER: install.path,
  EIDO_EVENTKIT_HELPER_SHA256: install.sha256,
})

/** The settings to put in by hand where this script cannot. Quoted: the default path has a space. */
export const pinLines = (install: EventKitHelperInstall): string =>
  `EIDO_EVENTKIT_HELPER="${install.path}"\nEIDO_EVENTKIT_HELPER_SHA256=${install.sha256}`

type Env = Readonly<Record<string, string | undefined>>

/** The stack's directory: `EIDO_STACK_DIR`, else the dev stack's. */
export function stackDir(home: string, env: Env): string {
  return (
    env.EIDO_STACK_DIR ??
    path.join(home, "Library/Application Support/eido-dev")
  )
}

/** The agent's socket: the path the stack gives the gate as `EIDO_EVENTKIT_HELPER_SOCKET`. */
export function agentSocket(home: string, env: Env): string {
  return eventKitHelperSocket(path.join(stackDir(home, env), "run"))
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
      "Allow eido-helper in System Settings, Privacy & Security, Calendars and Reminders, then run this again."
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

/** Asks macOS for both grants. 0 when both were given. */
async function askMacOs(
  deps: EventKitAgentDeps,
  helper: string,
  out: (line: string) => void
): Promise<number> {
  out("macOS asks twice now, for Calendars and for Reminders. Allow both.")
  const result = await authorizeEventKitHelper(deps, helper)
  out(authorizeReport(result))
  return result.calendars && result.reminders ? 0 : 1
}

/** Everything after the pin: the agent, the gate and the grants. The exit code. */
export async function finish(
  deps: EventKitAgentDeps,
  here: Pick<StackHere, "env" | "stack">,
  install: EventKitHelperInstall,
  pinned: boolean,
  out: (line: string) => void
): Promise<number> {
  await loadEventKitAgent(deps, {
    helper: install.path,
    socket: agentSocket(deps.home, here.env),
  })
  if (pinned) {
    out("ok: the calendar helper is installed. Starting eido again to use it.")
    if (here.stack(["reload"]) !== 0) return 1
  } else {
    out(
      "No stack.env on this Mac takes these two settings; put them in the gate's:"
    )
    out(pinLines(install))
  }
  const asked = await askMacOs(deps, install.path, out)
  if (asked === 0) out("Next, in eido: connect Apple Calendar and Reminders.")
  return asked
}

async function main(): Promise<number> {
  if (process.platform !== "darwin")
    throw new Error("the Eido Helper uses EventKit and builds on macOS only")
  const args = parseArgs(process.argv.slice(2))
  const home = homedir()
  const installDir = args.installDir ?? defaultInstallDir(home)
  const helper = path.join(installDir, HELPER_BINARY)
  const out = (line: string) => console.log(line)
  if (args.authorize) {
    if (!existsSync(helper))
      throw new Error(
        `no Helper at ${helper}; run pnpm install:eventkit-helper first`
      )
    return await askMacOs(agentDeps(home), helper, out)
  }
  const checkout = path.resolve(import.meta.dirname, "..")
  const stack = stackEffects()
  pinnedSettings(stack)
  const root = sourceRoot(checkout, stack)
  const pkg = path.join(root, "apps/helper")
  const build = spawnSync(
    "swift",
    ["build", "--package-path", pkg, "-c", "release"],
    { stdio: "inherit" }
  )
  if (build.status !== 0) throw new Error("swift build failed")
  let pinned = false
  const install = installEventKitHelper(
    path.join(pkg, ".build/release", HELPER_BINARY),
    installDir,
    (made) => {
      pinned = pinHelper(stack, pins(made))
    }
  )
  recordHelperSource(install.path, root, "eido-helper")
  return await finish(
    agentDeps(home),
    { env: stack.env, stack: stackCommand(checkout) },
    install,
    pinned,
    out
  )
}

if (import.meta.main) {
  try {
    process.exit(await main())
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
