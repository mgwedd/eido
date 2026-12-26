// Builds the Messages reader (apps/helper), installs it under the stack directory, loads its
// LaunchAgent (com.eido.messages.reader) and walks the owner through the Full Disk Access grant
// and the optional Contacts one (#1381, ADR 0017, "Amendment: the login stack"; infra/connectors.md,
// "Messages").
// Usage: pnpm install:messages-reader (which loads infra/ts-hooks.ts, so @eido/schemas resolves)
// macOS ties the grant to the exact binary, so an unchanged build leaves the installed copy alone, and
// a reader that already runs it is not restarted.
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
import { parseEnv } from "node:util"
import { agentLayout } from "../infra/stack/agent.ts"
import { loginReaderBinary, loginReaderSocket } from "../infra/stack/config.ts"
import type { EventKitAgentDeps } from "../infra/stack/eventkit-helper-agent.ts"
import {
  kickstartReaderArgs,
  loadMessagesReaderAgent,
  readerAccess,
  readerAgentIsCurrent,
  readerContacts,
  type ReaderAccess,
} from "../infra/stack/messages-reader-agent.ts"
import {
  askReaderContacts,
  queryReaderDoctor,
  type ReaderReply,
} from "../infra/stack/messages-reader-client.ts"
import { escapeXml } from "../infra/llama/launchd.ts"

export const FULL_DISK_ACCESS_PANE =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"

/** How long the install waits for the owner to turn the grant on, and how often it looks. */
export const GRANT_WAIT_MS = 300_000
/** Longer than the agent's restart throttle, so each restart really starts a new reader. */
export const GRANT_POLL_MS = 15_000
/** How long a freshly started reader has to open its socket. */
const START_TRIES = 10
const START_POLL_MS = 500
/** Each try waits up to 20 seconds in the reader for the owner to answer the prompt. */
const CONTACTS_TRIES = 3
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
  repoRoot: string
  /** Builds the reader and returns the built binary's path. */
  build: () => string
  doctor: (socketPath: string) => Promise<ReaderReply>
  askContacts: (socketPath: string) => Promise<ReaderReply>
  /** Runs `infra/stack/bin.ts` with these arguments and returns its exit code. */
  stack: (args: readonly string[]) => number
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

/** Offers names from Contacts. Whatever the owner answers, texts work without them. */
async function offerNames(
  deps: InstallDeps,
  socketPath: string
): Promise<void> {
  let contacts = readerContacts(await deps.doctor(socketPath))
  if (contacts === "not_asked") {
    deps.out(
      "macOS now asks for Contacts, so Eido can show names beside numbers. This is optional."
    )
    for (
      let tries = 0;
      contacts === "not_asked" && tries < CONTACTS_TRIES;
      tries++
    )
      contacts = readerContacts(await deps.askContacts(socketPath))
  }
  if (contacts === "not_asked")
    deps.out("No names for now. You can still answer the macOS question.")
  else if (contacts !== "granted")
    deps.out(
      "No names. To add them, turn on eido-messages-reader in System Settings > Privacy & Security > Contacts."
    )
}

/** Restarts the login agent's stack when it runs this checkout, so the gate learns of the reader. */
function restartStack(deps: InstallDeps): void {
  const plist = deps.agent.files.read(agentLayout(deps.agent.home).plistPath)
  const entry = escapeXml(`${deps.repoRoot}/infra/stack/supervisor-main.ts`)
  if (plist?.includes(entry) !== true) {
    deps.out("Run pnpm stack:restart so the gate picks the reader up.")
    return
  }
  if (deps.stack(["restart"]) !== 0)
    deps.out("The restart failed. Run pnpm stack:restart before going on.")
}

/** `running`: the stack was not restarted, so a gate that does not know the reader yet still must be. */
async function connect(deps: InstallDeps, running: boolean): Promise<boolean> {
  if (running) {
    if (deps.stack(["gate", "connect", "messages"]) === 0) return true
    restartStack(deps)
  }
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
  const settings = parseEnv(
    agent.files.read(path.join(stackDir, "stack.env")) ?? ""
  )
  if ((env.EIDO_STACK_PLANE ?? settings.EIDO_STACK_PLANE) === "split")
    throw new Error(
      "EIDO_STACK_PLANE=split: the plane installs the reader (infra/plane-split.md, --messages-reader)"
    )
  const binary = loginReaderBinary(stackDir)
  if (existsSync(binary))
    out("If the reader changed, macOS needs Full Disk Access for it again.")
  const source = deps.build()
  // Before the binary exists, so a gate that restarts meanwhile can check the socket's directory.
  agent.files.ensurePrivateDir(path.join(stackDir, "run"))
  agent.files.ensurePrivateDir(path.join(stackDir, "run", "messages-reader"))
  const result = installReaderBinary(source, binary)
  out(`${result}: ${binary}`)
  if (result === "replaced")
    out(
      "The reader changed. If its Full Disk Access switch still shows on, remove the entry and add it again."
    )
  const socketPath = loginReaderSocket(path.join(stackDir, "run"))
  const running =
    result === "unchanged" &&
    readerAgentIsCurrent(agent, stackDir) &&
    readerAccess(await deps.doctor(socketPath)) !== "unreachable"
  if (!running) {
    await loadMessagesReaderAgent(agent, stackDir)
    restartStack(deps)
  }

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
  await offerNames(deps, socketPath)
  if (!(await connect(deps, running))) {
    out("Then run: pnpm stack:gate connect messages")
    return 1
  }
  out("Last step: choose the conversations Eido may read in the app.")
  return 0
}

function installDeps(repoRoot: string): InstallDeps {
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
    repoRoot,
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
    askContacts: askReaderContacts,
    stack: (args) =>
      spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          path.join(repoRoot, "infra/stack/bin.ts"),
          ...args,
        ],
        { cwd: repoRoot, stdio: "inherit" }
      ).status ?? 1,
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
