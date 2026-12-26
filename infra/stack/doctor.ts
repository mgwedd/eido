// The stack's preflight checks (#625), as a library: `pnpm stack:doctor` prints them, start runs
// the blocking ones first, and a setup UI can call `runDoctor` itself. Every check is read-only
// and returns ok, warn or fail with a fix: a machine-readable action and the command to run. The one
// thing written is GitHub's last answer to the `update` check, in the run directory, for an owner who
// turned that question on (EIDO_UPDATE_CHECK).
// Each check names the platforms it runs on; the Mac pieces (the Keychain, launchd) are additions
// to a base that also runs on Windows and Linux.
// apps/web/.env.local is read for key names; only APP_BASE_URL's value is compared, never shown.
import { parseEnv } from "node:util"

import {
  validateMessagesReaderDoctor,
  validateMessagesReaderResponse,
  type MessagesReaderDoctor,
} from "@eido/schemas"

import {
  MESSAGES_READER_DIR_NAME,
  MESSAGES_READER_LABEL,
  MESSAGES_READER_PRODUCT,
  MESSAGES_READER_SOCKET_NAME,
} from "../host/messages-reader.ts"
import { PLANE_ROOT } from "../host/plane-base.ts"
import {
  buildConfig,
  lockPathFrom,
  USER_PROFILES_FILE,
} from "../llama/config.ts"
import {
  modelPathOf,
  parseLock,
  parseUserProfiles,
  selectProfile,
  unchosenProfile,
  withUserProfiles,
  type ModelLock,
  type ModelProfile,
} from "../llama/lock.ts"
import { pairProblem } from "../llama/memory.ts"
import { verifyBuild, verifyModel } from "../llama/verify.ts"
import type { Fetch } from "../tailscale/measure.ts"
import { parseDnsName } from "../tailscale/serve-routes.ts"
import {
  buildStackConfig,
  healthUrl,
  logFilePath,
  pathsFor,
  pidFilePath,
  planeOf,
  runFilePath,
  smallLlamaPortOf,
  stackDirOf,
  type Env,
  type Platform,
  type ProcessName,
  type StackConfig,
  type Plane,
  loginReaderBinary,
} from "./config.ts"
import { parseHealState } from "./heal-state.ts"
import { storedProbeArgs } from "./keychain-unlock.ts"
import {
  describePlaneDaemon,
  planeDaemon,
  planeHealth,
  PLANE_DAEMONS,
} from "./plane-status.ts"
import type { ReaderReply } from "./messages-reader-client.ts"
import { describeListeners, listenersOn, type Exec } from "./ports.ts"
import { processControl, tailscaleBin } from "./process-control.ts"
import type { FileStat } from "./settings.ts"
import { healthProblem, parsePidRecord, recordRuns } from "./supervise.ts"
import { findUpdate } from "./update-check.ts"
import { mountOptions, parseDf, volumeProblem } from "./volume.ts"

export type CheckId =
  | "node"
  | "dependencies"
  | "settings"
  | "tailscale"
  | "stack-config"
  | "web-env"
  | "keychain"
  | "gate-volume"
  | "vault"
  | "push"
  | "llama-pin"
  | "llama-health"
  | "gmail"
  | "relay"
  | "disk"
  | "stack"
  | "update"
  | "ports"

export type FixAction =
  | "install-node"
  | "install-dependencies"
  | "start-tailscale"
  | "connect-tailscale"
  | "enable-magicdns"
  | "create-web-env"
  | "add-web-env-keys"
  | "add-base-url"
  | "fix-settings"
  | "run-setup"
  | "use-keychain-file"
  | "chmod-keychain"
  | "move-gate-data"
  | "unlock-keychain"
  | "install-llama-build"
  | "download-model"
  | "start-llama"
  | "free-port"
  | "check-relay"
  | "free-disk"
  | "restart-stack"
  | "update-stack"

export type Fix = { action: FixAction; text: string }

export type CheckStatus = "ok" | "warn" | "fail"

export type Check = {
  id: CheckId
  /** The platforms this check runs on. */
  platforms: readonly Platform[]
  status: CheckStatus
  summary: string
  /** How to clear a warn or fail. A warn about work not built yet has none. */
  fix?: Fix
  /**
   * The check fails but the stack can still start: inference is added from the Admin page (#628),
   * so a missing model or a stopped llama-server must not stop the first run (#648).
   */
  startsWithoutIt?: true
}

export type DoctorFiles = {
  exists: (path: string) => boolean
  read: (path: string) => string | undefined
  /** Only for what the `update` check remembers between runs. */
  write: (path: string, text: string) => void
  stat: (path: string) => FileStat | undefined
}

export type DoctorDeps = {
  platform: Platform
  /** The environment with stack.env applied. */
  env: Env
  home: string
  repoRoot: string
  /** `process.version`, for example `v24.3.0`. */
  nodeVersion: string
  exec: Exec
  fetch: Fetch
  files: DoctorFiles
  sha256: (path: string) => Promise<string>
  now: () => number
  /** Asks the Messages reader's socket for its `doctor` answer, as the owner (#1147). */
  readerDoctor: (socketPath: string) => Promise<ReaderReply>
  /** The bytes this user can still write on the volume holding `path`; undefined when it cannot be read. */
  freeBytes: (path: string) => number | undefined
  /** This machine's memory in bytes. */
  totalMemory: number
  /** GitHub's `main`, asked only with EIDO_UPDATE_CHECK=1 (update-check.ts). */
  remoteMain: () => Promise<string | undefined>
}

export type DoctorOptions = {
  /** Check the tailnet: Tailscale itself and APP_BASE_URL. False for `--no-serve`. */
  serve: boolean
  /** Check the model's size but skip its hash, which takes seconds. */
  quick: boolean
  /** This start's gate unlocks its own keychain when a passphrase is stored (#1380). */
  unlocking?: boolean
  /**
   * The checks before a start or a restart: only what a start needs. What the stack does now, the
   * relay, free space and a waiting update are left out, so none of them delays or stops it.
   */
  starting?: boolean
}

const ALL: readonly Platform[] = ["darwin", "win32", "linux"]
const MAC: readonly Platform[] = ["darwin"]
const NOT_MAC: readonly Platform[] = ["win32", "linux"]
const WINDOWS: readonly Platform[] = ["win32"]

/** The keychain setup creates on macOS when EIDO_GATE_KEYCHAIN_PATH is not set. */
export const defaultKeychainPath = (home: string): string =>
  pathsFor("darwin").join(
    home,
    "Library",
    "Keychains",
    "eido",
    "eido.keychain-db"
  )

/** The development file vault setup points the gate at on Windows and Linux (ADR 0013). */
export const defaultVaultFile = (
  platform: Platform,
  env: Env,
  home: string
): string =>
  pathsFor(platform).join(stackDirOf(platform, env, home), "gate", "vault.json")

/** The keys apps/web reads from .env.local at start (docs/auth0-setup.md). */
export const WEB_ENV_KEYS = [
  "AUTH0_DOMAIN",
  "AUTH0_CLIENT_ID",
  "AUTH0_CLIENT_SECRET",
  "AUTH0_SECRET",
  "APP_BASE_URL",
  "EIDO_OWNER_EMAIL",
] as const

/** `text` quoted for the platform's shell: POSIX single quotes, or double quotes on Windows. */
export const quote = (text: string, platform: Platform = "darwin"): string =>
  platform === "win32"
    ? `"${text.replaceAll('"', '""')}"`
    : `'${text.replaceAll("'", `'\\''`)}'`

type Make = (
  id: CheckId,
  summary: string,
  fix?: Fix,
  platforms?: readonly Platform[]
) => Check
const make =
  (status: CheckStatus): Make =>
  (id, summary, fix, platforms = ALL) => ({
    id,
    platforms,
    status,
    summary,
    ...(fix === undefined ? {} : { fix }),
  })
const ok = make("ok")
const warn = make("warn")
const fail = make("fail")
const fix = (action: FixAction, text: string): Fix => ({ action, text })

const set = (env: Env, key: string): string | undefined => {
  const value = env[key]
  return value === undefined || value === "" ? undefined : value
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined

function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "")
  } catch {
    return undefined
  }
}

/** Whether `version` (v24.3.0) meets an engines range of the form `>=24`, `>=24.1` or `>=24.1.2`. */
export function meetsEngines(
  version: string,
  range: string
): boolean | undefined {
  const wanted = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim())
  const actual = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (wanted === null || actual === null) return undefined
  for (let i = 1; i <= 3; i++) {
    const a = Number(actual[i])
    const w = Number(wanted[i] ?? 0)
    if (a !== w) return a > w
  }
  return true
}

const INSTALL_NODE: Record<Platform, string> = {
  darwin: "brew install node",
  win32: "winget install OpenJS.NodeJS",
  linux: "install Node from https://nodejs.org/en/download",
}

function checkNode(deps: DoctorDeps): Check {
  const join = (...parts: string[]) => pathsFor(deps.platform).join(...parts)
  const range = field(
    field(
      parseJson(deps.files.read(join(deps.repoRoot, "package.json"))),
      "engines"
    ),
    "node"
  )
  if (typeof range !== "string")
    return fail(
      "node",
      "package.json has no engines.node range",
      fix("install-dependencies", "git checkout package.json")
    )
  const meets = meetsEngines(deps.nodeVersion, range)
  if (meets === true) return ok("node", `node ${deps.nodeVersion} (${range})`)
  return fail(
    "node",
    meets === undefined
      ? `cannot compare node ${deps.nodeVersion} with engines ${range}`
      : `node ${deps.nodeVersion} does not meet engines ${range}`,
    fix("install-node", INSTALL_NODE[deps.platform])
  )
}

function checkDependencies(deps: DoctorDeps): Check {
  const join = (...parts: string[]) => pathsFor(deps.platform).join(...parts)
  return deps.files.exists(join(deps.repoRoot, "node_modules", ".modules.yaml"))
    ? ok("dependencies", "node_modules is installed")
    : fail(
        "dependencies",
        "node_modules is not installed",
        fix("install-dependencies", "pnpm install --frozen-lockfile")
      )
}

/** Windows has no mode bits; stack.env's ADR 0013 builds no ACL check, so it is reported, not faked. */
function checkSettingsAccess(): Check {
  return warn(
    "settings",
    "stack.env permissions are not checked on Windows; no ACL check is built (ADR 0013)",
    undefined,
    WINDOWS
  )
}

const START_TAILSCALE: Record<Platform, string> = {
  darwin: "open -a Tailscale",
  win32: "Start-Service Tailscale",
  linux: "sudo systemctl start tailscaled",
}

async function checkTailscale(
  deps: DoctorDeps
): Promise<{ check: Check; host?: string }> {
  const bin = tailscaleBin(deps.platform)
  const run = await deps.exec(bin, ["status", "--json"])
  if (run.code !== 0)
    return {
      check: fail(
        "tailscale",
        `${bin} status failed: ${run.stderr.trim() || `exit ${run.code}`}`,
        fix("start-tailscale", START_TAILSCALE[deps.platform])
      ),
    }
  const state = field(parseJson(run.stdout), "BackendState")
  if (state !== "Running")
    return {
      check: fail(
        "tailscale",
        `Tailscale is not connected (${typeof state === "string" ? state : "unknown state"})`,
        fix("connect-tailscale", "tailscale up")
      ),
    }
  try {
    const host = parseDnsName(run.stdout)
    return { check: ok("tailscale", `running, MagicDNS host ${host}`), host }
  } catch (error) {
    return {
      check: fail(
        "tailscale",
        (error as Error).message,
        fix("enable-magicdns", "tailscale set --accept-dns=true")
      ),
    }
  }
}

function checkWebEnv(deps: DoctorDeps, edgeOrigin: string | undefined): Check {
  const join = (...parts: string[]) => pathsFor(deps.platform).join(...parts)
  const relative = join("apps", "web", ".env.local")
  const text = deps.files.read(join(deps.repoRoot, relative))
  const values = text === undefined ? {} : parseEnv(text)
  const auth0Configured =
    set(deps.env, "AUTH0_DOMAIN") !== undefined ||
    set(values, "AUTH0_DOMAIN") !== undefined ||
    set(deps.env, "EIDO_ASSISTANT_EMAILS") !== undefined ||
    set(values, "EIDO_ASSISTANT_EMAILS") !== undefined ||
    Object.keys(values).some((k) => k.startsWith("AUTH0_"))

  if (!auth0Configured) {
    return ok("web-env", "passkey sign-in (Auth0 not configured)")
  }

  if (text === undefined)
    return fail(
      "web-env",
      `${relative} is missing`,
      fix(
        "create-web-env",
        `${deps.platform === "win32" ? "copy" : "cp"} ${join("apps", "web", ".env.example")} ${relative}`
      )
    )
  // Only key names leave this function, and whether APP_BASE_URL lists the edge origin.
  const missing = WEB_ENV_KEYS.filter((key) => (values[key] ?? "") === "")
  if (missing.length > 0)
    return fail(
      "web-env",
      `${relative} has no value for ${missing.join(", ")}`,
      fix(
        "add-web-env-keys",
        `set ${missing.join(", ")} in ${relative} (docs/auth0-setup.md)`
      )
    )
  if (edgeOrigin === undefined)
    return ok("web-env", `${relative} has the Auth0 keys`)
  const listed = (values["APP_BASE_URL"] ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/\/$/, ""))
  if (!listed.includes(edgeOrigin))
    return fail(
      "web-env",
      `APP_BASE_URL in ${relative} does not include ${edgeOrigin}`,
      fix("add-base-url", `add ${edgeOrigin} to APP_BASE_URL in ${relative}`)
    )
  return ok("web-env", `${relative} has the Auth0 keys and ${edgeOrigin}`)
}

async function checkKeychain(
  deps: DoctorDeps,
  unlocking: boolean
): Promise<Check> {
  const check = (status: Make, summary: string, f?: Fix) =>
    status("keychain", summary, f, MAC)
  const path = set(deps.env, "EIDO_GATE_KEYCHAIN_PATH")
  if (path === undefined)
    return check(
      fail,
      "EIDO_GATE_KEYCHAIN_PATH is not set",
      fix("run-setup", "pnpm stack:setup")
    )
  const stat = deps.files.stat(path)
  if (stat === undefined)
    return check(
      fail,
      `no keychain at ${path}`,
      fix("run-setup", "pnpm stack:setup")
    )
  if (!stat.isFile)
    return check(
      fail,
      `${path} is not a regular file`,
      fix(
        "use-keychain-file",
        "set EIDO_GATE_KEYCHAIN_PATH to the keychain file itself: pnpm stack:setup"
      )
    )
  const mode = stat.mode & 0o777
  if (mode !== 0o600)
    return check(
      fail,
      `${path} has mode ${mode.toString(8).padStart(4, "0")}, not 0600`,
      fix("chmod-keychain", `chmod 600 ${quote(path)}`)
    )
  // A start whose gate unlocks the keychain itself must not ask it first: `security` can put up
  // a password dialog for a locked keychain.
  if (
    unlocking &&
    (await deps.exec("security", storedProbeArgs(deps.home, path))).code === 0
  )
    return check(ok, `${path}: the gate unlocks it at start`)
  const info = await deps.exec("security", ["show-keychain-info", path])
  if (info.code !== 0)
    return check(
      fail,
      `${path} is locked or unreadable`,
      fix("unlock-keychain", `security unlock-keychain ${quote(path)}`)
    )
  // `security` prints the settings to stderr: `Keychain "…" lock-on-sleep timeout=300s`.
  if (/" [^"\n]*(lock-on-sleep|timeout=)/.test(info.stderr + info.stdout))
    return check(
      warn,
      `${path} can lock (auto-lock is on), and a locked keychain stops every connector`,
      fix("unlock-keychain", "pnpm stack:keychain")
    )
  return check(ok, `${path} is unlocked, mode 0600`)
}

/**
 * The gate keeps its private copy of the file helper in its data directory (#903), and the copy's
 * owner and mode checks mean nothing on a volume that ignores ownership, is not local or is
 * mounted noexec. Node cannot read mount flags, so the gate cannot check this itself (ADR 0006,
 * #932); this does, from `df -P` and `mount`, on the nearest directory that exists. It runs only
 * when the gate has a file helper. The split plane's data directory is fixed under
 * `/Library/Application Support/Eido` on the boot volume, so it is not checked there.
 */
async function checkGateVolume(
  deps: DoctorDeps,
  dataDir: string
): Promise<Check> {
  const path = pathsFor(deps.platform)
  const check = (status: Make, summary: string, f?: Fix) =>
    status("gate-volume", summary, f, MAC)
  const move = fix(
    "move-gate-data",
    "set EIDO_GATE_DATA_DIR in stack.env to a directory on a local volume that honours ownership, such as the boot volume"
  )
  let existing = dataDir
  while (!deps.files.exists(existing) && path.dirname(existing) !== existing)
    existing = path.dirname(existing)
  const df = parseDf((await deps.exec("df", ["-P", existing])).stdout)
  const mounts = await deps.exec("mount", [])
  const options =
    df === undefined || mounts.code !== 0
      ? undefined
      : mountOptions(mounts.stdout, df.device, df.mountPoint)
  if (df === undefined || options === undefined)
    return check(
      fail,
      `could not read the mount options of the volume holding ${dataDir}`,
      move
    )
  const problem = volumeProblem(options)
  return problem === undefined
    ? check(
        ok,
        `${dataDir} is on ${df.mountPoint}, local and honouring ownership`
      )
    : check(fail, `${dataDir} is on ${df.mountPoint}, which ${problem}`, move)
}

async function checkGateVolumeIfNeeded(
  deps: DoctorDeps,
  config: StackConfig | undefined
): Promise<Check[]> {
  const dataDir = config?.processes.find((spec) => spec.name === "gate")?.env[
    "EIDO_GATE_DATA_DIR"
  ]
  return deps.platform === "darwin" &&
    set(deps.env, "EIDO_FILE_HELPER_PATH") !== undefined &&
    dataDir !== undefined
    ? [await checkGateVolume(deps, dataDir)]
    : []
}

/** Off macOS the gate has only the development file vault; there is no production vault (ADR 0013). */
function checkVault(deps: DoctorDeps): Check {
  const file = set(deps.env, "EIDO_GATE_VAULT_FILE")
  if (deps.env["EIDO_DEV_VAULT"] === "1" && file !== undefined)
    return warn(
      "vault",
      `development file vault at ${file}; there is no production vault off macOS (ADR 0013)`,
      undefined,
      NOT_MAC
    )
  return fail(
    "vault",
    "no gate vault: set EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE",
    fix("run-setup", "pnpm stack:setup"),
    NOT_MAC
  )
}

function checkPush(deps: DoctorDeps): Check {
  const subject = set(deps.env, "EIDO_PUSH_VAPID_SUBJECT")
  return subject === undefined
    ? warn(
        "push",
        "EIDO_PUSH_VAPID_SUBJECT is not set, so push stays off",
        fix("run-setup", "pnpm stack:setup")
      )
    : ok("push", `Web Push subject ${subject}`)
}

function checkGmail(deps: DoctorDeps): Check {
  const google = set(deps.env, "EIDO_GOOGLE_CLIENT_ID")
  const missing = ["EIDO_GMAIL_CLIENT_ID", "EIDO_GMAIL_READ_CLIENT_ID"].filter(
    (key) => set(deps.env, key) === undefined && google === undefined
  )
  return missing.length === 0
    ? ok(
        "gmail",
        google !== undefined &&
          set(deps.env, "EIDO_GMAIL_CLIENT_ID") === undefined &&
          set(deps.env, "EIDO_GMAIL_READ_CLIENT_ID") === undefined
          ? "Google OAuth client id is set"
          : "both Gmail client ids are set"
      )
    : warn(
        "gmail",
        `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set, so Gmail cannot connect`,
        fix("run-setup", "pnpm stack:setup")
      )
}

type LlamaPaths = { binary: string; modelPath: string; port: number }

function llamaPaths(
  deps: DoctorDeps,
  lock: ModelLock,
  profile: ModelProfile,
  lockPath: string
): LlamaPaths {
  // The arch only names the release asset, which the doctor does not pick.
  const config = buildConfig(deps.env, deps.home, lockPath, lock, {
    os: deps.platform,
    arch: process.arch,
  })
  return {
    binary: config.binary,
    modelPath: modelPathOf(profile, config.modelDir, config.join),
    port: config.port,
  }
}

/** model.lock plus the profiles `llama add` wrote. */
function lockOf(deps: DoctorDeps, text: string): ModelLock {
  const base = parseLock(text)
  const profilesPath = pathsFor(deps.platform).join(
    stackDirOf(deps.platform, deps.env, deps.home),
    USER_PROFILES_FILE
  )
  const user = deps.files.read(profilesPath)
  return user === undefined
    ? base
    : withUserProfiles(
        base,
        parseUserProfiles(user, profilesPath),
        profilesPath
      )
}

/** Why the file is not the profile's, or undefined when it is: the size alone, or the hash too. */
async function modelProblem(
  deps: DoctorDeps,
  path: string,
  profile: ModelProfile,
  quick: boolean
): Promise<string | undefined> {
  const stat = deps.files.stat(path)
  if (stat === undefined || !stat.isFile) return `no model file at ${path}`
  if (quick)
    return stat.size === profile.size
      ? undefined
      : `${path}: size mismatch: expected ${profile.size} bytes, actual ${stat.size}`
  const model = await verifyModel(path, profile, {
    size: (file) => Promise.resolve(deps.files.stat(file)?.size),
    sha256: deps.sha256,
    now: deps.now,
  })
  return model.ok ? undefined : model.message
}

/** What /health on this port answers, or undefined when nothing does. */
async function healthOf(
  deps: DoctorDeps,
  port: number
): Promise<{ url: string; status: number | undefined }> {
  const url = `http://127.0.0.1:${port}/health`
  try {
    return { url, status: (await deps.fetch(url)).status }
  } catch {
    return { url, status: undefined }
  }
}

/**
 * The second, smaller model, when `EIDO_LLAMA_SMALL_MODEL` names one: its file, whether it can run
 * beside the main one, and whether it answers. Never worse than a warning, since eido uses the main model when the small one is out.
 */
async function checkSmallLlama(
  deps: DoctorDeps,
  lock: ModelLock,
  mainProfile: ModelProfile,
  defaultLock: string,
  quick: boolean
): Promise<Check[]> {
  const id = set(deps.env, "EIDO_LLAMA_SMALL_MODEL")
  if (id === undefined) return []
  const llama = "pnpm --filter @eido/infra llama"
  const main = "eido uses the main model instead"
  let profile: ModelProfile
  let port: number
  try {
    profile = selectProfile(lock, id)
    port = smallLlamaPortOf(deps.env)
  } catch (error) {
    return [
      warn(
        "llama-pin",
        `small model: ${(error as Error).message}; ${main}`,
        fix("fix-settings", `${llama} use --small --off`)
      ),
    ]
  }
  const { modelPath } = llamaPaths(deps, lock, profile, defaultLock)
  const problem = await modelProblem(deps, modelPath, profile, quick)
  const checks = [
    problem === undefined
      ? ok(
          "llama-pin",
          `small model: profile ${id} matches the pin${quick ? " (size only)" : ""}`
        )
      : warn(
          "llama-pin",
          `small model: ${problem}; ${main}`,
          fix("download-model", `${llama} fetch --model ${id}`)
        ),
  ]
  // The main launcher stops a small model that does not fit beside it, so starting it is no fix.
  const pair = pairProblem(mainProfile, profile, deps.totalMemory)
  if (pair !== undefined)
    return [
      ...checks,
      warn(
        "llama-health",
        `small model: ${main}: ${pair}`,
        fix("fix-settings", `${llama} use --small --off`)
      ),
    ]
  const { url, status } = await healthOf(deps, port)
  checks.push(
    status === 200
      ? ok("llama-health", `small model: ${url} answers 200`)
      : warn(
          "llama-health",
          `small model: ${url} ${status === undefined ? "does not answer" : `answers ${status}`}; ${main}`,
          fix(
            "start-llama",
            deps.platform === "darwin"
              ? `${llama} use ${id} --small`
              : `${llama} start --small`
          )
        )
  )
  return checks
}

async function checkLlama(deps: DoctorDeps, quick: boolean): Promise<Check[]> {
  const join = (...parts: string[]) => pathsFor(deps.platform).join(...parts)
  const defaultLock = join(deps.repoRoot, "infra", "model.lock")
  let lock: ModelLock
  let profile: ModelProfile
  let paths: LlamaPaths
  try {
    lock = lockOf(
      deps,
      deps.files.read(lockPathFrom(deps.env, defaultLock)) ?? ""
    )
    profile = selectProfile(
      lock,
      set(deps.env, "EIDO_LLAMA_MODEL") ??
        unchosenProfile(
          lock,
          (p) =>
            deps.files.stat(llamaPaths(deps, lock, p, defaultLock).modelPath)
              ?.isFile === true,
          set(deps.env, "EIDO_LLAMA_SMALL_MODEL")
        )
    )
    paths = llamaPaths(deps, lock, profile, defaultLock)
  } catch (error) {
    return [
      fail(
        "llama-pin",
        (error as Error).message,
        fix("fix-settings", "git checkout infra/model.lock")
      ),
    ]
  }
  const q = (text: string) => quote(text, deps.platform)
  const download =
    profile.location.kind === "download"
      ? fix(
          "download-model",
          `${deps.platform === "win32" ? "curl.exe" : "curl"} -L --fail -o ${q(paths.modelPath)} ${q(profile.location.source)}`
        )
      : fix(
          "fix-settings",
          `point profile ${profile.id} at an existing GGUF, or run: pnpm --filter @eido/infra llama use ${lock.defaultProfile}`
        )
  const checks: Check[] = []
  const build = await verifyBuild(paths.binary, lock, deps.exec)
  const modelStat = deps.files.stat(paths.modelPath)
  if (!build.ok)
    checks.push(
      fail(
        "llama-pin",
        build.message,
        fix(
          "install-llama-build",
          `install llama.cpp ${lock.llamaCppBuild} at ${paths.binary}: infra/llama-server.md, "Install the build and a model"`
        )
      )
    )
  else if (modelStat === undefined || !modelStat.isFile)
    checks.push({
      ...fail("llama-pin", `no model file at ${paths.modelPath}`, download),
      startsWithoutIt: true,
    })
  else {
    const problem = await modelProblem(deps, paths.modelPath, profile, quick)
    checks.push(
      problem === undefined
        ? ok(
            "llama-pin",
            `${lock.llamaCppBuild} and profile ${profile.id} match the pin${quick ? " (size only)" : ""}`
          )
        : fail("llama-pin", problem, download)
    )
  }
  const { url: health, status } = await healthOf(deps, paths.port)
  // The launchd job is macOS only; elsewhere llama start runs the server in the foreground.
  const start =
    deps.platform === "darwin"
      ? "pnpm --filter @eido/infra llama install"
      : "pnpm --filter @eido/infra llama start"
  checks.push(
    status === 200
      ? ok("llama-health", `${health} answers 200`)
      : {
          ...fail(
            "llama-health",
            `${health} ${status === undefined ? "does not answer" : `answers ${status}`}`,
            fix("start-llama", start)
          ),
          startsWithoutIt: true,
        }
  )
  checks.push(
    ...(await checkSmallLlama(deps, lock, profile, defaultLock, quick))
  )
  return checks
}

const PORT_VARIABLES = {
  gate: "EIDO_GATE_PHONE_PORT",
  core: "EIDO_CORE_PORT",
  web: "EIDO_WEB_PORT",
} as const

/** The process group a pid belongs to (POSIX). */
async function groupOf(exec: Exec, pid: number): Promise<number | undefined> {
  const run = await exec("ps", ["-o", "pgid=", "-p", String(pid)])
  const group = Number(run.stdout.trim())
  return run.code === 0 && Number.isSafeInteger(group) && group > 0
    ? group
    : undefined
}

/**
 * Each port free, or held by what the stack's pid file names for it: the process group on
 * macOS and Linux, the pid itself on Windows.
 */
async function checkPorts(
  deps: DoctorDeps,
  config: StackConfig
): Promise<Check[]> {
  const checks: Check[] = []
  for (const spec of config.processes) {
    const listeners = await listenersOn(deps.exec, spec.port, deps.platform)
    if (listeners.length === 0) {
      checks.push(ok("ports", `${spec.port} (${spec.name}) is free`))
      continue
    }
    const record = parsePidRecordText(
      deps.files.read(pidFilePath(config, spec.name))
    )
    const foreign: typeof listeners = []
    for (const listener of listeners) {
      const owner =
        deps.platform === "win32"
          ? listener.pid
          : await groupOf(deps.exec, listener.pid)
      if (record === undefined || owner !== record.pid) foreign.push(listener)
    }
    const pids = foreign.map((l) => l.pid)
    checks.push(
      foreign.length === 0
        ? ok(
            "ports",
            `${spec.port} (${spec.name}) is held by the running stack (pid ${record?.pid})`
          )
        : fail(
            "ports",
            `${spec.port} (${spec.name}) is in use by ${describeListeners(foreign)}`,
            fix(
              "free-port",
              `${
                deps.platform === "win32"
                  ? pids.map((pid) => `taskkill /PID ${pid}`).join(" & ")
                  : `kill ${pids.join(" ")}`
              }, or set ${PORT_VARIABLES[spec.name]} in stack.env`
            )
          )
    )
  }
  return checks
}

/**
 * Split mode (#779): the gate, core and parser broker are the plane's LaunchDaemons, not the
 * stack's processes, so each is checked as a daemon and, for the gate and core when they run, by
 * their loopback health URL. The broker has none, so a running one is ok on its launchd state. The check id is
 * `ports` and carries no fix, because the report schema has no plane id or action yet. A daemon
 * that is down does not stop web from starting (`startsWithoutIt`): web shows the gate as
 * unreachable, and the owner fixes the plane with the plane script.
 */
async function checkPlane(
  deps: DoctorDeps,
  config: StackConfig
): Promise<Check[]> {
  const checks: Check[] = []
  for (const name of PLANE_DAEMONS) {
    const daemon = await planeDaemon(name, {
      exec: deps.exec,
      exists: deps.files.exists,
    })
    const summary = describePlaneDaemon(name, daemon)
    if (daemon.state !== "running") {
      checks.push({
        ...fail("ports", summary, undefined, MAC),
        startsWithoutIt: true,
      })
      continue
    }
    if (name === "parser") {
      // No health URL: the broker answers over its socket, which the owner cannot reach.
      checks.push(ok("ports", summary, undefined, MAC))
      continue
    }
    const status = await planeHealth(name, config, deps.fetch)
    const url = healthUrl(name, config.ports[name])
    checks.push(
      status === 200
        ? ok("ports", `${summary}; ${url} answers 200`, undefined, MAC)
        : {
            ...fail(
              "ports",
              `${summary}; ${url} ${status === undefined ? "does not answer" : `answers ${status}`}`,
              undefined,
              MAC
            ),
            startsWithoutIt: true,
          }
    )
  }
  return checks
}

/** Where the plane, and the login stack, put the reader's socket: the owner's stack run dir (ADR 0017, decision 5). */
export const messagesReaderSocket = (env: Env, home: string): string =>
  `${stackDirOf("darwin", env, home)}/run/${MESSAGES_READER_DIR_NAME}/${MESSAGES_READER_SOCKET_NAME}`

const MESSAGES_READER_INSTALLED_PATH = `${PLANE_ROOT}/${MESSAGES_READER_DIR_NAME}/${MESSAGES_READER_PRODUCT}`

/** What the reader's Contacts permission means for the names beside texts, which are optional. */
function readerNames(
  contacts: MessagesReaderDoctor["contacts"],
  split: boolean
): string {
  switch (contacts) {
    case "granted":
      return "names from Contacts"
    case "denied":
      return "no names (optional): Contacts is off for eido-messages-reader in System Settings > Privacy & Security > Contacts"
    case "not_asked":
      return `no names yet (optional): ${split ? "allow Contacts in the app's Messages setup" : "run pnpm install:messages-reader to allow Contacts"}`
    case undefined:
      return `no names (optional): this reader is older than this checkout; ${split ? "run the plane plan again with a new build" : "run pnpm install:messages-reader"}`
  }
}

/**
 * The Messages reader (#1147, ADR 0017): the owner's login agent that reads chat.db, installed by
 * the plane plan on the split plane and by `pnpm install:messages-reader` on the login stack
 * (#1381). The check asks
 * its socket for the `doctor` op, as the owner, and reports only what that answers: whether it can
 * open chat.db, four row counts and its Contacts permission, never an identifier or text. The id is `ports`, with no fix,
 * for the reason `checkPlane` gives: the report schema has no reader id or action yet. Not
 * installed is a warn, since reading Messages is opt in; the other failures do not stop the stack
 * (`startsWithoutIt`): the gate answers Messages calls `unavailable` until the owner fixes them.
 */
async function checkMessagesReader(
  deps: DoctorDeps,
  plane: Plane
): Promise<Check> {
  const label = "messages reader"
  const split = plane === "split"
  const install = "pnpm install:messages-reader"
  const binary = split
    ? MESSAGES_READER_INSTALLED_PATH
    : loginReaderBinary(stackDirOf("darwin", deps.env, deps.home))
  const down = (summary: string): Check => ({
    ...fail("ports", `${label}: ${summary}`, undefined, MAC),
    startsWithoutIt: true,
  })
  const reply = await deps.readerDoctor(
    messagesReaderSocket(deps.env, deps.home)
  )
  const installed = deps.files.exists(
    `${deps.home}/Library/LaunchAgents/${MESSAGES_READER_LABEL}.plist`
  )
  if (reply.kind === "absent" && !installed)
    return warn(
      "ports",
      split
        ? `${label}: not installed (optional); add --messages-reader <path to eido-messages-reader> to the plane plan to read Messages`
        : `${label}: not installed (optional); run ${install} to read Messages`,
      undefined,
      MAC
    )
  if (reply.kind === "absent" || reply.kind === "down")
    return down(
      `not running; log in as the owner and check ~/Library/Logs/eido-dev/messages-reader.err.log, or ${split ? "run the plane plan again" : `run ${install}`}`
    )
  if (reply.kind === "denied")
    return down(
      split
        ? "the socket refused this account; run the plane plan again to restore its directory's mode and ACL"
        : `the socket refused this account; run ${install}`
    )
  if (reply.kind === "malformed")
    return down("answered with something that is not a reader reply")
  const noAccess = down(
    split
      ? `no Full Disk Access; in System Settings > Privacy & Security > Full Disk Access, add and enable eido-messages-reader (${binary}), then run \`launchctl kickstart -k gui/$(id -u)/${MESSAGES_READER_LABEL}\``
      : `no Full Disk Access; run ${install}, which opens the setting, and turn on eido-messages-reader (${binary})`
  )
  const envelope = validateMessagesReaderResponse(reply.body)
  if (!envelope.ok)
    return down(
      "its answer does not match the reader contract; the reader and this checkout are different versions"
    )
  if (!envelope.value.ok) {
    switch (envelope.value.code) {
      case "no_full_disk_access":
        return noAccess
      case "schema_mismatch":
        return down(
          "schema mismatch: chat.db has a layout this reader does not know; update Eido after a macOS update"
        )
      default:
        return down(
          `the reader refused the doctor request (${envelope.value.code})`
        )
    }
  }
  const doctor = validateMessagesReaderDoctor(envelope.value.result)
  if (!doctor.ok)
    return down(
      "schema mismatch: its doctor answer does not match the reader contract; the reader and this checkout are different versions"
    )
  const { fullDiskAccess, counts, contacts } = doctor.value
  if (!fullDiskAccess) return noAccess
  if (counts === null)
    return down(
      "schema mismatch: it reports access to chat.db but no row counts"
    )
  return ok(
    "ports",
    `${label}: ok; ${String(counts.chats)} chats, ${String(counts.messages)} messages, ${String(counts.handles)} handles, ${String(counts.attachments)} attachments; ${readerNames(contacts, split)}`,
    undefined,
    MAC
  )
}

/**
 * Whether what the stack started still runs. A pid file whose process is gone is a crash (every
 * deliberate stop removes the file), and `start-failed` is what the last failed start left. Core can
 * run and still say that something is wrong, such as a gate that is older than it. A stack
 * that was stopped on purpose is ok: there is nothing to fix.
 */
export async function checkStack(
  deps: DoctorDeps,
  config: StackConfig
): Promise<{ check: Check; running: boolean }> {
  const { argsOf } = processControl(deps.platform, deps.exec)
  const running: ProcessName[] = []
  const crashed: ProcessName[] = []
  for (const { name } of config.processes) {
    const record = parsePidRecordText(
      deps.files.read(pidFilePath(config, name))
    )
    if (record === undefined) continue
    const runs = await recordRuns(record, argsOf)
    ;(runs ? running : crashed).push(name)
  }
  const heal = deps.files.read(runFilePath(config, "heal.json"))
  const again =
    heal !== undefined && parseHealState(heal).pending
      ? "; eido keeps trying to start it by itself"
      : ""
  const down = (summary: string) => ({
    check: {
      ...fail(
        "stack",
        `${summary}${again}`,
        fix("restart-stack", "pnpm stack:update")
      ),
      startsWithoutIt: true as const,
    },
    running: running.length > 0,
  })
  if (crashed.length > 0)
    return down(
      `${crashed.join(", ")} stopped unexpectedly; see ${crashed.map((name) => logFilePath(config, name)).join(", ")}`
    )
  const failure = deps.files.read(runFilePath(config, "start-failed"))?.trim()
  if (failure !== undefined && failure !== "")
    return down(`the last start failed: ${failure}`)
  const core = config.processes.find(({ name }) => name === "core")
  if (core !== undefined && running.includes("core")) {
    const problem = await healthProblem(deps.fetch, core.healthUrl)
    if (problem !== undefined) return down(problem)
  }
  return {
    check: ok(
      "stack",
      running.length === 0
        ? "eido is stopped; pnpm stack:prod --background starts it"
        : `${running.join(", ")} running`
    ),
    running: running.length > 0,
  }
}

/** The gate's agent port on the relay, asked without a token: a relay that is up refuses it with 401. */
async function checkRelay(deps: DoctorDeps, url: string): Promise<Check> {
  let status: number | undefined
  try {
    status = (await deps.fetch(new URL("/agent/poll", url).href)).status
  } catch {
    status = undefined
  }
  if (status === 401) return ok("relay", `the relay answers on ${url}`)
  return {
    ...fail(
      "relay",
      `Claude cannot reach eido: ${status === undefined ? `the relay does not answer on ${url}` : `what answers on ${url} is not the relay (status ${status})`}`,
      fix(
        "check-relay",
        "in the mac-mcp-relay checkout, run deploy/macos/relay-status.sh --instance mac"
      )
    ),
    startsWithoutIt: true,
  }
}

/** Below this eido still runs, but its databases, its backups and the next build are close to failing. */
export const LOW_DISK_BYTES = 5 * 1024 ** 3

function checkDisk(deps: DoctorDeps, config: StackConfig): Check {
  const path = pathsFor(deps.platform)
  let existing = config.stackDir
  while (!deps.files.exists(existing) && path.dirname(existing) !== existing)
    existing = path.dirname(existing)
  const free = deps.freeBytes(existing)
  if (free === undefined)
    return warn("disk", `could not read the free space for ${config.stackDir}`)
  const gb = `${(free / 1024 ** 3).toFixed(1)} GB free`
  return free < LOW_DISK_BYTES
    ? warn(
        "disk",
        `the disk is nearly full (${gb}), and eido cannot save anything once it is`,
        fix(
          "free-disk",
          `free some space on the disk holding ${config.stackDir}`
        )
      )
    : ok("disk", gb)
}

async function checkUpdate(
  deps: DoctorDeps,
  config: StackConfig,
  running: boolean,
  quick: boolean
): Promise<Check> {
  // The gate gives the Admin page's request two seconds, so that one never waits for GitHub.
  const found = await findUpdate(deps, config, { running, wait: !quick })
  return found.command === undefined
    ? ok("update", found.summary)
    : warn("update", found.summary, fix("update-stack", found.command))
}

const parsePidRecordText = (text: string | undefined) =>
  text === undefined ? undefined : parsePidRecord(text)

/** Every check for the platform, in a fixed order; `ports` last, since start runs its own. */
export async function runDoctor(
  deps: DoctorDeps,
  options: DoctorOptions
): Promise<Check[]> {
  const checks: Check[] = [checkNode(deps), checkDependencies(deps)]
  if (deps.platform === "win32") checks.push(checkSettingsAccess())
  let host = set(deps.env, "EIDO_TAILNET_HOST")
  if (options.serve) {
    const tailscale = await checkTailscale(deps)
    checks.push(tailscale.check)
    host ??= tailscale.host
  }
  let config: StackConfig | undefined
  try {
    config = buildStackConfig({
      mode: "prod",
      platform: deps.platform,
      plane: planeOf(deps.env),
      env: deps.env,
      home: deps.home,
      repoRoot: deps.repoRoot,
      nodePath: "node",
      tailnetHost: host ?? "localhost",
    })
  } catch (error) {
    checks.push(
      fail(
        "stack-config",
        (error as Error).message,
        fix("fix-settings", "pnpm stack:setup")
      )
    )
  }
  const edgeOrigin =
    options.serve && host !== undefined && config !== undefined
      ? new URL(config.url).origin
      : undefined
  checks.push(
    checkWebEnv(deps, edgeOrigin),
    // Split: the vault and its keychain belong to the plane's gate user, not to this account.
    ...(config?.plane === "split"
      ? []
      : [
          deps.platform === "darwin"
            ? await checkKeychain(deps, options.unlocking === true)
            : checkVault(deps),
        ]),
    ...(await checkGateVolumeIfNeeded(deps, config)),
    checkPush(deps),
    ...(await checkLlama(deps, options.quick)),
    checkGmail(deps)
  )
  if (config !== undefined && options.starting !== true) {
    checks.push(checkDisk(deps, config))
    const { check, running } = await checkStack(deps, config)
    checks.push(check, await checkUpdate(deps, config, running, options.quick))
    const relay = set(deps.env, "EIDO_ASSISTANT_RELAY_URL")
    if (relay !== undefined) checks.push(await checkRelay(deps, relay))
  }
  if (config !== undefined) {
    if (config.plane === "split")
      checks.push(...(await checkPlane(deps, config)))
    if (deps.platform === "darwin")
      checks.push(await checkMessagesReader(deps, config.plane))
    checks.push(...(await checkPorts(deps, config)))
  }
  return checks
}

/** The lines doctor prints for a check: status and summary, then the fix under it. */
export function formatCheck(check: Check): string[] {
  const head = `${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.summary}`
  return check.fix === undefined || check.status === "ok"
    ? [head]
    : [head, `     fix: ${check.fix.text}`]
}

/**
 * What to run next: the fix of the first failure that has one, else of an update that waits. What
 * stops a start comes first, then a stack that is down, then what it runs without.
 */
export function nextCommand(checks: readonly Check[]): string | undefined {
  const fixable = failed(checks).filter((check) => check.fix !== undefined)
  const next =
    fixable.find((check) => check.startsWithoutIt !== true) ??
    fixable.find((check) => check.id === "stack") ??
    fixable[0] ??
    checks.find((check) => check.id === "update" && check.status === "warn")
  return next?.fix?.text
}

export const failed = (checks: readonly Check[]): Check[] =>
  checks.filter((check) => check.status === "fail")
