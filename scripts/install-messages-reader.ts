// Builds the Messages reader (apps/helper), installs it under the stack directory, loads its
// LaunchAgent (com.eido.messages.reader) and walks the owner through the Full Disk Access grant
// (#1381, ADR 0017, "Amendment: the login stack"; infra/connectors.md, "Messages").
// Usage: pnpm install:messages-reader (which loads infra/ts-hooks.ts, so @eido/schemas resolves)
// macOS ties the grant to the exact binary, so an unchanged build leaves the installed copy alone.
// The stack finds the installed reader by itself: nothing goes into stack.env.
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
import { loginReaderBinary, loginReaderSocket } from "../infra/stack/config.ts"
import type { EventKitAgentDeps } from "../infra/stack/eventkit-helper-agent.ts"
import {
  kickstartReaderArgs,
  loadMessagesReaderAgent,
  readerAccess,
  type ReaderAccess,
} from "../infra/stack/messages-reader-agent.ts"
import {
  queryReaderDoctor,
  type ReaderReply,
} from "../infra/stack/messages-reader-client.ts"
import { recordHelperSource } from "../infra/stack/helper-source.ts"
import { stackEffects } from "../infra/stack/effects.ts"
import { isPlaneSplit, sourceRoot, stackCommand } from "./helper-install.ts"

export const FULL_DISK_ACCESS_PANE =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"

/** How long the install waits for the owner to turn the grant on, and how often it looks. */
export const GRANT_WAIT_MS = 300_000
/** Longer than the agent's restart throttle, so each restart really starts a new reader. */
export const GRANT_POLL_MS = 15_000
/** How long a freshly started reader has to open its socket. */
const START_TRIES = 10
const START_POLL_MS = 500
/** `connect messages` needs the gate, which a restarted stack starts in the background. */
const CONNECT_TRIES = 5
const CONNECT_POLL_MS = 3_000

const digest = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex")

/**
 * Puts `source` at `target`, mode 0500, unless the file there already has the same bytes: macOS
 * ties Full Disk Access to the binary, so replacing it with the same build would lose the grant.
 * Refuses a directory group or others can write.
 */
export function installReaderBinary(
  source: string,
  target: string
): "installed" | "replaced" | "unchanged" {
  const dir = path.dirname(target)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if ((statSync(dir).mode & 0o022) !== 0)
    throw new Error(`${dir} is writable by group or others; fix its mode first`)
  const existed = existsSync(target)
  if (existed && digest(target) === digest(source)) return "unchanged"
  // Copy beside the target and rename, so launchd never runs a half-written binary.
  const staged = `${target}.new`
  rmSync(staged, { force: true })
  copyFileSync(source, staged)
  chmodSync(staged, 0o500)
  renameSync(staged, target)
  return existed ? "replaced" : "installed"
}

export type InstallDeps = {
  agent: EventKitAgentDeps
  env: Readonly<Record<string, string | undefined>>
  /** Whether the plane runs the gate; throws when the stack's settings cannot be read. */
  split: () => boolean
  /** Builds the reader and returns the built binary's path. */
  build: () => string
  doctor: (socketPath: string) => Promise<ReaderReply>
  /** Runs `infra/stack/bin.ts` with these arguments and returns its exit code. */
  stack: (args: readonly string[]) => number
  /** Records which sources the installed binary was built from (helper-source.ts). */
  record: (binary: string) => void
  out: (line: string) => void
}

async function askReader(
  deps: InstallDeps,
  socketPath: string
): Promise<ReaderAccess> {
  let access = readerAccess(await deps.doctor(socketPath))
  for (
    let tries = 1;
    access === "unreachable" && tries < START_TRIES;
    tries++
  ) {
    await deps.agent.sleep(START_POLL_MS)
    access = readerAccess(await deps.doctor(socketPath))
  }
  return access
}

/** Opens the Full Disk Access pane and waits until the reader can read chat.db. */
async function grant(
  deps: InstallDeps,
  binary: string,
  socketPath: string
): Promise<ReaderAccess> {
  const { agent, out } = deps
  await agent.exec("open", [FULL_DISK_ACCESS_PANE])
  await agent.exec("open", ["-R", binary])
  out(
    "Turn on eido-messages-reader under Full Disk Access. If it is not listed, drag it there from the Finder window that just opened."
  )
  out("Waiting for the grant...")
  const deadline = agent.now() + GRANT_WAIT_MS
  let access: ReaderAccess = "no_full_disk_access"
  while (access !== "ready" && access !== "schema_mismatch") {
    if (agent.now() >= deadline) break
    await agent.sleep(GRANT_POLL_MS)
    await agent.exec("launchctl", kickstartReaderArgs(agent.uid))
    access = await askReader(deps, socketPath)
  }
  return access
}

async function connect(deps: InstallDeps): Promise<boolean> {
  for (let tries = 1; ; tries++) {
    if (deps.stack(["gate", "connect", "messages"]) === 0) return true
    if (tries >= CONNECT_TRIES) return false
    await deps.agent.sleep(CONNECT_POLL_MS)
  }
}

/** The whole install. Returns the process's exit code. */
export async function installMessagesReader(
  deps: InstallDeps
): Promise<number> {
  const { agent, env, out } = deps
  if (agent.uid === 0)
    throw new Error("run this as yourself, not as root or with sudo")
  const stackDir =
    env.EIDO_STACK_DIR ??
    path.join(agent.home, "Library/Application Support/eido-dev")
  if (deps.split())
    throw new Error(
      "EIDO_STACK_PLANE=split: the plane installs the reader (infra/plane-split.md, --messages-reader)"
    )
  const source = deps.build()
  // Before the binary exists, so a gate that restarts meanwhile can check the socket's directory.
  agent.files.ensurePrivateDir(path.join(stackDir, "run"))
  agent.files.ensurePrivateDir(path.join(stackDir, "run", "messages-reader"))
  const binary = loginReaderBinary(stackDir)
  const result = installReaderBinary(source, binary)
  deps.record(binary)
  out(`${result}: ${binary}`)
  if (result === "replaced")
    out(
      "The build changed, so macOS drops the old Full Disk Access grant. If the switch still shows on, remove the entry and add it again."
    )
  await loadMessagesReaderAgent(agent, stackDir)
  // The stack finds the reader by its place, so the gate only has to start again.
  if (deps.stack(["reload"]) !== 0)
    out("eido did not start again. Run pnpm stack:doctor before going on.")

  const socketPath = loginReaderSocket(path.join(stackDir, "run"))
  let access = await askReader(deps, socketPath)
  if (access === "no_full_disk_access")
    access = await grant(deps, binary, socketPath)
  if (access === "schema_mismatch") {
    out(
      "The reader does not know this chat.db layout, or does not match this checkout. Update Eido, then run this again."
    )
    return 1
  }
  if (access !== "ready") {
    out(
      access === "unreachable"
        ? `The reader is not answering. Look in ${path.join(agent.home, "Library/Logs/eido-dev/messages-reader.err.log")}, then run this again.`
        : "No Full Disk Access yet. Turn it on, then run this again."
    )
    return 1
  }
  out("The reader can read Messages.")
  if (!(await connect(deps))) {
    out("Then run: pnpm stack:gate connect messages")
    return 1
  }
  out("Last step: choose the conversations Eido may read in the app.")
  return 0
}

function installDeps(checkout: string): InstallDeps {
  const stack = stackEffects()
  const repoRoot = sourceRoot(checkout, stack)
  const pkg = path.join(repoRoot, "apps/helper")
  return {
    agent: {
      uid: userInfo().uid,
      home: homedir(),
      exec: (command, args) =>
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
        }),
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
    },
    env: process.env,
    split: () => isPlaneSplit(stack),
    build: () => {
      const build = spawnSync(
        "swift",
        [
          "build",
          "--package-path",
          pkg,
          "-c",
          "release",
          "--product",
          "eido-messages-reader",
        ],
        { stdio: "inherit" }
      )
      if (build.status !== 0) throw new Error("swift build failed")
      return path.join(pkg, ".build/release/eido-messages-reader")
    },
    doctor: (socketPath) => queryReaderDoctor(socketPath),
    stack: stackCommand(checkout),
    record: (binary) =>
      recordHelperSource(binary, repoRoot, "eido-messages-reader"),
    out: (line) => console.log(line),
  }
}

if (import.meta.main) {
  try {
    if (process.platform !== "darwin")
      throw new Error("the Messages reader runs on macOS only")
    if (process.argv.length > 2)
      throw new Error("usage: pnpm install:messages-reader")
    const root = path.resolve(import.meta.dirname, "..")
    process.exit(await installMessagesReader(installDeps(root)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
