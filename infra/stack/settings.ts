// The stack's settings store (#625): `stack.env` under the stack dir, non-secret `KEY=value`
// lines written by the system (setup, `llama use`, a future setup UI), mode 0600 on macOS and
// Linux. Windows has no mode bits; there is no ACL check (ADR 0013). Every stack
// command loads it; a variable already set in the environment wins. Only allowlisted keys are
// accepted, so a typo or a secret fails loudly. Secrets never go here: client secrets, the Bridge
// password and tokens stay in the gate vault, and the Auth0 values stay in apps/web/.env.local.
// A file that is damaged or cut short starts nothing, since a limit the owner set may be what is
// missing. What eido last started with is kept beside it, and from that a damaged file is mended.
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

const HEADER =
  "# Written by the Eido stack (pnpm stack:setup). Non-secret settings only. The last line is # END."
const END = "# END"

/** A line that holds no setting: nothing, or a note. */
const NOTE = /^\s*(?:#.*)?$/
const SETTING = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/
/** What may follow a closing quote. */
const AFTER = /^\s*(?:#.*)?$/

/** A line eido cannot take a setting from. `key` is the setting it is about, when it still says. */
export type LostLine = { line: number; key?: string; why: string }

type ReadLines = {
  settings: StackSettings
  lost: LostLine[]
  /** The end is missing, and nothing says which settings went with it. */
  cut: boolean
  /** A line holds what no line can, which may stand where other lines were. */
  garbled: boolean
}

/** What only a damaged file holds: a control character, or bytes that were no text. */
const GARBLED = /[^\P{Cc}\t]|\ufffd/u

const linesOf = (text: string): string[] => text.split(/\r?\n/)

/** Whether `text` is the start of a file eido wrote, and no more. An empty file is one too. */
const isCut = (text: string, lines: readonly string[]): boolean =>
  HEADER.startsWith(text) || (lines[0] === HEADER && !lines.includes(END))

/** Why the value on a line cannot be read, and the quote it opens without closing it. */
function brokenValue(
  value: string
): { why: string; open?: string } | undefined {
  const quote = /^["'`]/.exec(value)?.[0]
  if (quote === undefined) return undefined
  const end = value.indexOf(quote, 1)
  if (end === -1) return { why: "cannot be read", open: quote }
  return AFTER.test(value.slice(end + 1))
    ? undefined
    : { why: "has text after its closing quote" }
}

/** The line that closes `quote`, opened on line `from`; `from` itself when none does. */
function closedAt(
  lines: readonly string[],
  from: number,
  quote: string
): number {
  const at = lines.findIndex(
    (line, index) => index > from && line.split(quote).length % 2 === 0
  )
  return at === -1 ? from : at
}

/**
 * Reads the file line by line: every setting that is whole, and each line that is not. Node's own
 * parser reads each value, but drops a line it cannot read without a word. What stands between an
 * open quote and the one that closes it may be a part of that value, so it is no setting; and a
 * later line of a key that is damaged takes the earlier one away, as it would when whole.
 */
function readLines(text: string): ReadLines {
  const lines = linesOf(text)
  const cut = isCut(text, lines)
  const settings: StackSettings = {}
  const lost: LostLine[] = []
  let garbled = false
  let inside = -1
  for (const [index, line] of lines.entries()) {
    const number = index + 1
    const lose = (key: string | undefined, why: string) => {
      if (key !== undefined && isSettingKey(key)) delete settings[key]
      lost.push({ line: number, ...(key === undefined ? {} : { key }), why })
      garbled ||= GARBLED.test(line)
      // Two lines can have become one, and then the second setting is lost with the first.
      for (const [name] of line.matchAll(/EIDO_[A-Z0-9_]+/g))
        if (name !== key && isSettingKey(name)) {
          delete settings[name]
          lost.push({
            line: number,
            key: name,
            why: `${name}: line ${number} is inside another value`,
          })
        }
    }
    if (NOTE.test(line) && index > inside) continue
    const [, key, value = ""] = SETTING.exec(line) ?? []
    if (index <= inside) {
      if (key !== undefined)
        lose(key, `${key}: line ${number} is inside another value`)
      continue
    }
    if (key === undefined) {
      const named = /EIDO_[A-Z0-9_]+/.exec(line)?.[0]
      const known =
        named !== undefined && isSettingKey(named) ? named : undefined
      lose(
        known,
        `${known === undefined ? "" : `${known}: `}line ${number} cannot be read`
      )
      continue
    }
    const broken = brokenValue(value)
    if (broken !== undefined) {
      lose(key, `${key}: line ${number} ${broken.why}`)
      if (broken.open !== undefined)
        inside = closedAt(lines, index, broken.open)
      continue
    }
    // The end of a cut file can be the first half of a value.
    if (cut && number === lines.length) {
      lose(key, `${key}: line ${number} is cut short`)
      continue
    }
    const read = parseEnv(line)[key] ?? ""
    const problem = settingProblem(key, read)
    if (problem === undefined && isSettingKey(key)) settings[key] = read
    else lose(key, problem ?? `${key} is not a stack setting`)
  }
  return { settings, lost, cut, garbled }
}

/** Why `stack.env` cannot be used, and what a person has to know to put it right. */
export class SettingsError extends Error {
  readonly kind: "open-to-others" | "damaged"
  /** What of the file is lost: names of settings, and lines that name none. */
  readonly lost: readonly string[]
  constructor(
    kind: SettingsError["kind"],
    message: string,
    lost: readonly string[] = []
  ) {
    super(message)
    this.kind = kind
    this.lost = lost
  }
}

/** What looks like the name of a setting, and is short enough to show. */
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const CUT = "it is cut short, so settings are missing from it"
const ITS_END = "its end"

function damageOf({ lost, cut }: ReadLines): SettingsError | undefined {
  const why = [...lost.map((line) => line.why), ...(cut ? [CUT] : [])]
  if (why.length === 0) return undefined
  const names = lost.map(({ key, line }) =>
    key !== undefined && NAME.test(key) ? key : `line ${line}`
  )
  return new SettingsError("damaged", why.join("; "), [
    ...new Set([...names, ...(cut ? [ITS_END] : [])]),
  ])
}

/** The settings in `stack.env` text; throws a SettingsError that names everything it cannot read. */
export function parseStackSettings(text: string): StackSettings {
  const read = readLines(text)
  const damage = damageOf(read)
  if (damage !== undefined) throw damage
  return read.settings
}

const BARE = /^[A-Za-z0-9_./:@+,=-]*$/

/** The file text for `settings`, keys in allowlist order, one `KEY=value` line each. */
export function formatStackSettings(settings: StackSettings): string {
  const lines = [HEADER]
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
  const text = `${[...lines, END].join("\n")}\n`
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
  /** Replaces the file whole or not at all, at mode 0600. */
  replace: (path: string, text: string) => void
  /** mkdir -p, then chmod 700. */
  ensurePrivateDir: (path: string) => void
}

const permissions = (mode: number) => mode & 0o777

/**
 * The settings in `path`, or none when there never was a file. Refuses anything but a regular file,
 * a mode other than 0600 (POSIX only), and a file with anything in it that is not a setting.
 */
export function readStackSettings(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): StackSettings {
  const stat = files.stat(path)
  if (stat === undefined) {
    // Eido started with settings before, so this is not a Mac without any: a limit may be gone.
    if (files.stat(startedPath(path)) === undefined) return {}
    throw new SettingsError("damaged", `${path} is gone`, ["the file is gone"])
  }
  if (!stat.isFile)
    throw new SettingsError("damaged", `${path} is not a regular file`)
  if (platform !== "win32" && permissions(stat.mode) !== 0o600)
    throw new SettingsError(
      "open-to-others",
      `${path} has mode ${permissions(stat.mode).toString(8).padStart(4, "0")}, not 0600; fix with: chmod 600 '${path}'`
    )
  try {
    return parseStackSettings(files.read(path) ?? "")
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error
    throw new SettingsError(error.kind, `${path}: ${error.message}`, error.lost)
  }
}

/** Where the settings eido last started with are kept, as it read them then. */
const startedPath = (path: string): string => `${path}.last-start`

/**
 * Keeps the settings eido has just started with, from which a damaged file is mended. Best effort:
 * eido runs, whether or not they could be kept.
 */
export function keepStartedSettings(
  files: SettingsFiles,
  path: string,
  platform: Platform
): void {
  try {
    if (files.stat(path) === undefined) return
    const text = formatStackSettings(readStackSettings(files, path, platform))
    if (files.read(startedPath(path)) !== text)
      files.replace(startedPath(path), text)
  } catch {
    // Damaged since the start, or the disk is full: what was kept before stays.
  }
}

/** The settings eido last started with, or undefined when none are kept or they are damaged too. */
function startedSettings(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): StackSettings | undefined {
  try {
    return files.stat(startedPath(path)) === undefined
      ? undefined
      : readStackSettings(files, startedPath(path), platform)
  } catch {
    return undefined
  }
}

/**
 * Whether a damaged file can be mended from what eido last started with. A link or a folder at its
 * place is somebody's own doing, so that is for them to take away.
 */
export const canMend = (
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): boolean =>
  files.stat(path)?.isFile !== false &&
  startedSettings(files, path, platform) !== undefined

type Mended = {
  settings: StackSettings
  /** Settings that are as they were when eido last started. */
  asBefore: SettingKey[]
  /** What is still not known: names of settings, and lines that name none. */
  unknown: string[]
}

/** What is whole in the file, and the rest as it was when eido last started. */
function mended(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): Mended {
  const read = readLines(files.read(path) ?? "")
  const { settings, lost, cut, garbled } = read
  const started = startedSettings(files, path, platform)
  const keys = new Set(lost.map(({ key }) => key))
  // A loss without a name can be any setting that is not there.
  const any =
    cut ||
    garbled ||
    lost.some(({ key }) => key === undefined || !KEYS.has(key))
  const asBefore = SETTING_KEYS.filter(
    (key) =>
      settings[key] === undefined &&
      started?.[key] !== undefined &&
      (any || keys.has(key))
  )
  for (const key of asBefore) settings[key] = started?.[key] ?? ""
  return {
    settings,
    asBefore,
    unknown: started === undefined ? [...(damageOf(read)?.lost ?? [])] : [],
  }
}

/**
 * The settings of a file `readStackSettings` refuses, for whatever only looks at the eido that still
 * runs with them: never to start a part of it. `unknown` names what they may be missing.
 */
export function settingsToLook(
  files: Pick<SettingsFiles, "read" | "stat">,
  path: string,
  platform: Platform
): Pick<Mended, "settings" | "unknown"> {
  try {
    const { settings, unknown } = mended(files, path, platform)
    return { settings, unknown }
  } catch {
    // Not a file at all.
    return { settings: {}, unknown: [SETTINGS_FILE] }
  }
}

export type MendDeps = {
  files: Pick<SettingsFiles, "read" | "stat" | "replace"> & {
    setMode: (path: string, mode: number) => void
  }
  platform: Platform
  clock: { now: () => number }
  out: (line: string) => void
}

/**
 * How to put a damaged file right by hand, when nothing is kept to mend it from. `stat` is what is
 * at its place.
 */
function byHand(
  path: string,
  platform: Platform,
  cause: SettingsError,
  stat: FileStat | undefined
): SettingsError {
  if (stat === undefined)
    return new SettingsError(
      "damaged",
      `${cause.message}, and what eido last started with cannot be read. To begin without any settings, delete '${startedPath(path)}' and run this again.`,
      cause.lost
    )
  if (!stat.isFile)
    return new SettingsError(
      "damaged",
      `${cause.message}. eido takes its settings only from a file of its own, so that nothing else can change them. Move what is there away, and run this again.`,
      cause.lost
    )
  return new SettingsError(
    "damaged",
    `${cause.message}. Nothing was changed, since a limit you set may be what is lost. Open the file${platform === "darwin" ? ` (open -e '${path}')` : ""}, put that right or take it out, and run this again. To begin without any settings, delete the file.`,
    cause.lost
  )
}

/**
 * Makes a file `readStackSettings` refuses usable again: the owner's alone, with everything in it
 * that is still whole and the rest as it was when eido last started, all of it when the file is
 * gone. The file as it was is kept beside it. With nothing kept from a start it changes no setting
 * and throws, saying what to do.
 */
export function mendStackSettings(
  deps: MendDeps,
  path: string
): { settings: StackSettings; changed: "nothing" | "mode" | "settings" } {
  const { files, platform, out } = deps
  const stat = files.stat(path)
  const open =
    platform !== "win32" &&
    stat?.isFile === true &&
    permissions(stat.mode) !== 0o600
  if (open) {
    files.setMode(path, 0o600)
    out("Made eido's settings yours alone.")
  }
  try {
    return {
      settings: readStackSettings(files, path, platform),
      changed: open ? "mode" : "nothing",
    }
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error
    if (!canMend(files, path, platform))
      throw byHand(path, platform, error, stat)
    const { settings, asBefore } = mended(files, path, platform)
    if (stat === undefined) {
      files.replace(path, formatStackSettings(settings))
      out(
        `The file with eido's settings was gone. They are as they were when eido last started: ${asBefore.join(", ")}.`
      )
      return { settings, changed: "settings" }
    }
    const copy = `${path}.damaged-${deps.clock.now()}`
    files.replace(copy, files.read(path) ?? "")
    files.replace(path, formatStackSettings(settings))
    out(`Some of eido's settings could not be read: ${error.lost.join(", ")}.`)
    if (asBefore.length > 0)
      out(`As they were when eido last started: ${asBefore.join(", ")}.`)
    const before: ReadonlySet<string> = new Set(asBefore)
    if (error.lost.includes(ITS_END))
      out("What you set since then may be gone with its end.")
    const left = error.lost.filter(
      (name) => !before.has(name) && name !== ITS_END
    )
    if (left.length > 0)
      out(`Left out, as nothing is known of it: ${left.join(", ")}.`)
    out(`The file as it was: ${copy}`)
    return { settings, changed: "settings" }
  }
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
  files.replace(path, text)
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
