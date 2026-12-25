// The stack's settings store (#625): `stack.env` under the stack dir, non-secret `KEY=value`
// lines written by the system (setup, `llama use`, a future setup UI), mode 0600 on macOS and
// Linux. Windows has no mode bits; there is no ACL check (ADR 0013). Every stack
// command loads it; a variable already set in the environment wins. Only allowlisted keys are
// accepted, so a typo or a secret fails loudly. Secrets never go here: client secrets, the Bridge
// password and tokens stay in the gate vault, and the Auth0 values stay in apps/web/.env.local.
import { createPublicKey } from "node:crypto"
import { posix, win32 } from "node:path"
import { parseEnv } from "node:util"

import {
  ASSISTANT_RELAY_URL_ENV,
  ASSISTANT_SURFACES_ENV,
  BWS_SERVER_URL_ENV,
  OP_ACCOUNT_HOST_ENV,
  parseAssistantSetting,
  parseBitwardenServer,
  parseHeadroomSetting,
  parseOnePasswordHost,
} from "@eido/schemas"

import { OVERRIDES as LLAMA_OVERRIDES } from "../llama/config.ts"
import { parsePort } from "../tailscale/serve-routes.ts"
import {
  OVERRIDES,
  PASS_THROUGH,
  pathsFor,
  planeOf,
  stackDirOf,
  type Env,
  type Platform,
} from "./config.ts"

/** Where `stack.env` lives; read from the environment only, never from the file itself. */
export const STACK_DIR_VARIABLE = "EIDO_STACK_DIR"

export const SETTINGS_FILE = "stack.env"

/** Every key `stack.env` may hold. */
export const SETTING_KEYS = [
  ...OVERRIDES.filter((key) => key !== STACK_DIR_VARIABLE),
  ...PASS_THROUGH.gate,
  ...PASS_THROUGH.core,
  ...LLAMA_OVERRIDES.filter((key) => key !== "EIDO_LLAMA_PORT"),
  // The model id `llama use <id>` selects (#628).
  "EIDO_LLAMA_MODEL",
] as const

export type SettingKey = (typeof SETTING_KEYS)[number]
export type StackSettings = Partial<Record<SettingKey, string>>

const KEYS: ReadonlySet<string> = new Set(SETTING_KEYS)

export const isSettingKey = (key: string): key is SettingKey => KEYS.has(key)

const PORT_KEYS: ReadonlySet<string> = new Set([
  "EIDO_GATE_EGRESS_PORT",
  "EIDO_EDGE_PORT",
  "EIDO_WEB_PORT",
  "EIDO_CORE_PORT",
  "EIDO_GATE_PHONE_PORT",
  "EIDO_LLAMA_PORT",
  "EIDO_BRIDGE_IMAP_PORT",
  "EIDO_BRIDGE_SMTP_PORT",
])

/** Loopback hosts each host key accepts: the gate takes Bridge on 127.0.0.1 or ::1 only; core's model client also takes localhost. */
const HOST_KEYS: Readonly<Record<string, readonly string[]>> = {
  EIDO_BRIDGE_HOST: ["127.0.0.1", "::1"],
  EIDO_LLAMA_HOST: ["127.0.0.1", "::1", "localhost"],
}

/** Settings that name a file or directory; the value must be an absolute path. */
const PATH_KEYS: ReadonlySet<string> = new Set([
  "EIDO_EVENTKIT_HELPER",
  "EIDO_STACK_LOG_DIR",
  "EIDO_GATE_DATA_DIR",
  "EIDO_DATA_DIR",
  "EIDO_GATE_SOCKET",
  "EIDO_GATE_CONTROL_SOCKET",
  "EIDO_GATE_KEYCHAIN_PATH",
  "EIDO_FILE_HELPER_PATH",
  "EIDO_PASS_CLI_PATH",
  "EIDO_OP_CLI_PATH",
  "EIDO_BWS_CLI_PATH",
  "EIDO_BRIDGE_CERT_PATH",
  "EIDO_GATE_VAULT_FILE",
  "EIDO_HEADROOM_SOCKET",
])

/** Where the gate sends calendar invitations. */
const ADDRESS_KEYS: ReadonlySet<string> = new Set([
  "EIDO_PROTON_CALENDAR_OWNER_ADDRESS",
  "EIDO_OWNER_ADDRESS",
])

/** Settings that are a flag: `0` or `1`. */
const FLAG_KEYS: ReadonlySet<string> = new Set([
  "EIDO_GATE_SIMPLEFIN",
  "EIDO_DEV_VAULT",
  "EIDO_FILES_SYNC",
  "EIDO_UPDATE_CHECK",
])

/** Settings core reads as one inline JSON object (not a path); core checks the object's fields. */
const JSON_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "EIDO_REPLIES_CONFIG",
  "EIDO_TRIAGE_CONFIG",
  "EIDO_EXTRACTION_BACKFILL_CONFIG",
])

const isJsonObject = (value: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(value)
    return (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    )
  } catch {
    return false
  }
}

/** Where a password manager's command connects, checked by the reader the gate and `host plane` use. */
const PASSWORD_MANAGER_KEYS: Readonly<
  Record<string, (settings: Env) => unknown>
> = {
  [OP_ACCOUNT_HOST_ENV]: parseOnePasswordHost,
  [BWS_SERVER_URL_ENV]: parseBitwardenServer,
}

/** Settings core reads as a positive integer. */
const POSITIVE_INTEGER_KEYS: ReadonlySet<string> = new Set([
  "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES",
  "EIDO_DIGEST_SECTION_TOKENS",
  "EIDO_DRIVE_CHECK_HOURS",
  "EIDO_THINGS_SYNC_MINUTES",
])

/** The 24-hour `HH:MM` core's SimpleFIN daily sync takes (`parseSyncTime`). */
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/

/** Base64 of exactly one DER-encoded Ed25519 SPKI public key. */
function isEd25519Spki(value: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(value, "base64"),
      format: "der",
      type: "spki",
    })
    return (
      key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === value
    )
  } catch {
    return false
  }
}

/**
 * Settings the supervisor's `POST /settings` refuses. They choose where the gate's secrets
 * live, weaken its transport checks, name a program this Mac runs or say what the supervisor checks
 * an update's signature against, so only a command in a terminal on the Mac may write them. No web
 * admin page sets them.
 */
export const API_REFUSED_KEYS: ReadonlySet<string> = new Set([
  // These choose executable code run with the gate's identity.
  "EIDO_EVENTKIT_HELPER",
  "EIDO_EVENTKIT_HELPER_SHA256",
  "EIDO_PASS_CLI_PATH",
  "EIDO_PASS_CLI_SHA256",
  "EIDO_OP_CLI_PATH",
  "EIDO_OP_CLI_SHA256",
  "EIDO_BWS_CLI_PATH",
  "EIDO_BWS_CLI_SHA256",
  "EIDO_FILE_HELPER_PATH",
  "EIDO_FILE_HELPER_SHA256",
  // The model server: its program, and the file that says which one is fetched and how it is known.
  "EIDO_LLAMA_SERVER_BIN",
  "EIDO_MODEL_LOCK",
  // These choose where a password manager's access token is sent, and which host may be reached.
  "EIDO_BWS_SERVER_URL",
  "EIDO_OP_ACCOUNT_HOST",
  "EIDO_DEV_VAULT",
  "EIDO_GATE_VAULT_FILE",
  // The gate's secrets, and the record its control database is held to, are in this keychain.
  "EIDO_GATE_KEYCHAIN_PATH",
  // Moving the gate between the owner's login and the plane's daemons is a host change.
  "EIDO_STACK_PLANE",
  // Trusting a replacement key or clearing it changes who may write to core.
  "EIDO_CORE_ROLE_PUBLIC_KEY",
  // The supervisor holds an update's signature to the key in this database and to this address
  // (ADR 0025), and asks the new gate over this socket whether its checkpoint holds.
  "EIDO_GATE_DATA_DIR",
  "EIDO_WEBAUTHN_ORIGIN",
  "EIDO_WEBAUTHN_RP_ID",
  "EIDO_TAILNET_HOST",
  "EIDO_EDGE_PORT",
  "EIDO_GATE_CONTROL_SOCKET",
])

/** Why `value` is not a valid `key`, or undefined when it is. */
export function settingProblem(key: string, value: string): string | undefined {
  if (key === STACK_DIR_VARIABLE)
    return `${key} says where ${SETTINGS_FILE} lives; set it in the environment, not in the file`
  if (!isSettingKey(key)) return `${key} is not a stack setting`
  if (/[\r\n]/.test(value)) return `${key} must be one line`
  if (/[^\P{Cc}\t]/u.test(value)) return `${key} holds a control character`
  if (value.includes("'") && value.includes('"'))
    return `${key} cannot hold both quote characters`
  // Such a value is written in double quotes, where the file's reader takes \n for a new line.
  if (value.includes("'") && value.includes("\\"))
    return `${key} cannot hold both ' and \\`
  if (PORT_KEYS.has(key) && value !== "") {
    try {
      parsePort(value, key)
    } catch (error) {
      return (error as Error).message
    }
  }
  if (
    key === "EIDO_PUSH_VAPID_SUBJECT" &&
    value !== "" &&
    !/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(value)
  )
    return `${key} must be a mailto: address or an https: URL`
  const hosts = HOST_KEYS[key]
  if (hosts !== undefined && value !== "" && !hosts.includes(value))
    return `${key} must be a loopback host: ${hosts.join(", ")}`
  if (
    PATH_KEYS.has(key) &&
    value !== "" &&
    !posix.isAbsolute(value) &&
    !win32.isAbsolute(value)
  )
    return `${key} must be an absolute path`
  if (FLAG_KEYS.has(key) && value !== "" && value !== "0" && value !== "1")
    return `${key} must be 0 or 1`
  if (key === "EIDO_HEADROOM_URL" && value !== "") {
    try {
      parseHeadroomSetting({ [key]: value })
    } catch (error) {
      return (error as Error).message
    }
  }
  const parseManager = PASSWORD_MANAGER_KEYS[key]
  if (parseManager !== undefined) {
    try {
      parseManager({ [key]: value })
    } catch (error) {
      return (error as Error).message
    }
  }
  // The gate refuses these at startup; refusing them here stops a bad value before the plan or
  // the daemon sees it (#1186). Surfaces are checked on their own, against a stand-in URL.
  if (key === ASSISTANT_RELAY_URL_ENV && value !== "") {
    try {
      parseAssistantSetting({ [key]: value })
    } catch (error) {
      return (error as Error).message
    }
  }
  if (key === ASSISTANT_SURFACES_ENV && value !== "") {
    try {
      parseAssistantSetting({
        [ASSISTANT_RELAY_URL_ENV]: "http://127.0.0.1:1",
        [key]: value,
      })
    } catch (error) {
      return (error as Error).message
    }
  }
  // The gate does not start with any other.
  if (
    ADDRESS_KEYS.has(key) &&
    value.trim() !== "" &&
    !/^[^\s@]+@[^\s@]+$/.test(value.trim())
  )
    return `${key} must be one email address`
  if (key === "EIDO_PROTON_USERNAME" && value !== "" && !value.includes("@"))
    return `${key} must be an address`
  if (JSON_OBJECT_KEYS.has(key) && value !== "" && !isJsonObject(value))
    return `${key} must be a JSON object`
  if (key === "EIDO_SIMPLEFIN_MAX_RANGE_DAYS" && value !== "") {
    const days = /^\d+$/.test(value) ? Number(value) : Number.NaN
    if (!(days >= 1 && days <= 90))
      return `${key} must be an integer from 1 to 90`
  }
  if (key === "EIDO_SIMPLEFIN_SYNC_TIME" && value !== "" && !TIME.test(value))
    return `${key} must be a 24-hour time, HH:MM`
  if (
    POSITIVE_INTEGER_KEYS.has(key) &&
    value !== "" &&
    !(
      /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) >= 1
    )
  )
    return `${key} must be a positive integer`
  if (
    key === "EIDO_CORE_ROLE_PUBLIC_KEY" &&
    value !== "" &&
    !isEd25519Spki(value)
  )
    return `${key} must be a base64 Ed25519 SPKI public key`
  if (key === "EIDO_STACK_PLANE") {
    try {
      planeOf({ [key]: value })
    } catch (error) {
      return (error as Error).message
    }
  }
  return undefined
}

/** Like `settingProblem`, plus the keys the supervisor's settings endpoint refuses outright. */
export function apiSettingProblem(
  key: string,
  value: string
): string | undefined {
  if (API_REFUSED_KEYS.has(key))
    return `${key} cannot be changed through the settings endpoint; run the setup command on this machine`
  return settingProblem(key, value)
}

/** Checks every entry; throws an Error naming the first bad key. */
export function validateSettings(
  values: Readonly<Record<string, string | undefined>>
): StackSettings {
  const settings: StackSettings = {}
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue
    const problem = settingProblem(key, value)
    if (problem !== undefined || !isSettingKey(key))
      throw new Error(problem ?? `${key} is not a stack setting`)
    settings[key] = value
  }
  return settings
}

/** A line of the file: nothing, a note, or one setting with its value. */
const LINE = /^\s*(?:#.*|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*))?$/

/** Whether the line can be read. Node's parser drops one it cannot read without a word. */
function isWhole(line: string): boolean {
  const found = LINE.exec(line)
  if (found === null) return false
  const value = found[1] ?? ""
  const quote = /^["'`]/.exec(value)?.[0]
  return quote === undefined || value.indexOf(quote, 1) > 0
}

const linesOf = (text: string): string[] => text.split(/\r?\n/)

/** Parses `stack.env` text with node's own dotenv parser, then validates it. */
export function parseStackSettings(text: string): StackSettings {
  const broken = linesOf(text).findIndex((line) => !isWhole(line))
  if (broken !== -1) throw new Error(`line ${broken + 1} cannot be read`)
  return validateSettings(parseEnv(text))
}

/** Every setting of a damaged file that is still whole, and why each other line is not. */
function salvage(text: string): { settings: StackSettings; lost: string[] } {
  const settings: StackSettings = {}
  const lost: string[] = []
  for (const [index, line] of linesOf(text).entries()) {
    if (!isWhole(line)) {
      lost.push(`line ${index + 1} cannot be read`)
      continue
    }
    for (const [key, value = ""] of Object.entries(parseEnv(line))) {
      const problem = settingProblem(key, value)
      if (problem === undefined && isSettingKey(key)) settings[key] = value
      else lost.push(problem ?? `${key} is not a stack setting`)
    }
  }
  return { settings, lost }
}

const BARE = /^[A-Za-z0-9_./:@+,=-]*$/

/** The file text for `settings`, keys in allowlist order, one `KEY=value` line each. */
export function formatStackSettings(settings: StackSettings): string {
  const lines = [
    "# Written by the Eido stack (pnpm stack:setup). Non-secret settings only.",
  ]
  for (const key of SETTING_KEYS) {
    const value = settings[key]
    if (value === undefined) continue
    const problem = settingProblem(key, value)
    if (problem !== undefined) throw new Error(problem)
    const quoted = BARE.test(value)
      ? value
      : value.includes("'")
        ? `"${value}"`
        : `'${value}'`
    lines.push(`${key}=${quoted}`)
  }
  const text = `${lines.join("\n")}\n`
  // The next start reads this text, so it has to say what was meant.
  const again = parseStackSettings(text)
  for (const key of SETTING_KEYS)
    if (again[key] !== settings[key])
      throw new Error(`${key} has a value ${SETTINGS_FILE} cannot hold`)
  return text
}

export function stackSettingsPath(
  env: Env,
  home: string,
  platform: Platform
): string {
  return pathsFor(platform).join(stackDirOf(platform, env, home), SETTINGS_FILE)
}

export type FileStat = { isFile: boolean; mode: number; size: number }

export type SettingsFiles = {
  read: (path: string) => string | undefined
  /** lstat: a symlink is not a regular file. Undefined when nothing is at the path. */
  stat: (path: string) => FileStat | undefined
  /** Writes the file, creating it with mode 0600. */
  write: (path: string, text: string) => void
  /** mkdir -p, then chmod 700. */
  ensurePrivateDir: (path: string) => void
}

const permissions = (mode: number) => mode & 0o777

/**
 * The settings in `path`, or none when there is no file. Refuses anything but a regular file,
 * a mode other than 0600 (POSIX only), and any key outside the allowlist.
 */
export function readStackSettings(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): StackSettings {
  const stat = files.stat(path)
  if (stat === undefined) return {}
  if (!stat.isFile) throw new Error(`${path} is not a regular file`)
  if (platform !== "win32" && permissions(stat.mode) !== 0o600)
    throw new Error(
      `${path} has mode ${permissions(stat.mode).toString(8).padStart(4, "0")}, not 0600; fix with: chmod 600 '${path}'`
    )
  const text = files.read(path) ?? ""
  try {
    return parseStackSettings(text)
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`)
  }
}

/**
 * The settings of a file `readStackSettings` refuses, as far as they are whole: for the doctor, which
 * looks at the eido that still runs with them.
 */
export function wholeSettings(
  files: Pick<SettingsFiles, "read">,
  path: string
): StackSettings {
  try {
    return salvage(files.read(path) ?? "").settings
  } catch {
    return {}
  }
}

/**
 * Makes a file `readStackSettings` refuses usable again, for the setup: the owner's alone, and with
 * every setting that is still whole. The file as it was is kept beside it, and what is left out is
 * said.
 */
export function mendStackSettings(
  deps: {
    files: Pick<SettingsFiles, "read" | "stat"> & {
      setMode: (path: string, mode: number) => void
      replace: (path: string, text: string) => void
    }
    platform: Platform
    clock: { now: () => number }
    out: (line: string) => void
  },
  path: string
): StackSettings {
  const { files, platform, out } = deps
  const stat = files.stat(path)
  if (
    platform !== "win32" &&
    stat?.isFile === true &&
    permissions(stat.mode) !== 0o600
  ) {
    files.setMode(path, 0o600)
    out("Made eido's settings yours alone.")
  }
  try {
    return readStackSettings(files, path, platform)
  } catch {
    // Something in it cannot be read; what can be is carried over.
  }
  const text = files.read(path) ?? ""
  const { settings, lost } = salvage(text)
  const copy = `${path}.damaged-${deps.clock.now()}`
  files.replace(copy, text)
  files.replace(path, formatStackSettings(settings))
  out(`Some of eido's settings could not be read. The file as it was: ${copy}`)
  for (const why of lost) out(`Left out: ${why}`)
  return settings
}

/** Replaces the whole file with `settings`. */
export function writeStackSettings(
  files: SettingsFiles,
  path: string,
  settings: StackSettings,
  platform: Platform
): void {
  const text = formatStackSettings(settings)
  files.ensurePrivateDir(pathsFor(platform).dirname(path))
  files.write(path, text)
}

/** Sets one key, keeping the rest of the file. An empty value removes the key. */
export function writeStackSetting(
  files: SettingsFiles,
  path: string,
  key: SettingKey,
  value: string,
  platform: Platform
): StackSettings {
  const problem = settingProblem(key, value)
  if (problem !== undefined) throw new Error(problem)
  const settings = { ...readStackSettings(files, path, platform) }
  if (value === "") delete settings[key]
  else settings[key] = value
  writeStackSettings(files, path, settings, platform)
  return settings
}

/** The environment the stack runs with: `stack.env` under the real environment, which wins. */
export function applyStackSettings(env: Env, settings: StackSettings): Env {
  const merged: Record<string, string | undefined> = { ...settings }
  for (const [key, value] of Object.entries(env))
    if (value !== undefined) merged[key] = value
  return merged
}

/** One key from `stack.env`, or undefined when the file does not set it. */
export function getStackSetting(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  key: SettingKey,
  platform: Platform
): string | undefined {
  return readStackSettings(files, path, platform)[key]
}
