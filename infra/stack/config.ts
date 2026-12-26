// The local stack's one typed config (#374): where each process keeps its data, sockets and log,
// which loopback port it listens on, the Host headers it answers, and the WebAuthn origin. Every
// value has a default and an env override; nothing here is a secret. Hosts are fixed to
// 127.0.0.1: the stack never binds any other interface.
import { posix, win32 } from "node:path"

import {
  MESSAGES_READER_DIR_NAME,
  MESSAGES_READER_PRODUCT,
  MESSAGES_READER_SOCKET_NAME,
  MESSAGES_READER_SOCKET_ENV,
  MESSAGES_READER_UID_ENV,
} from "../host/messages-reader.ts"
import { parsePort } from "../tailscale/serve-routes.ts"
import { WEB_LIVE_DIR } from "./web-build.ts"
import {
  EVENTKIT_AGENT_DIR,
  eventKitHelperSocket,
} from "./eventkit-helper-agent.ts"

/** The Messages reader's socket under the stack's run directory, where the gate is told to look. */
export const loginReaderSocket = (runDir: string): string =>
  posix.join(runDir, MESSAGES_READER_DIR_NAME, MESSAGES_READER_SOCKET_NAME)

/** The login stack's installed reader: its presence is what turns the reader on for the stack. */
export const loginReaderBinary = (stackDir: string): string =>
  posix.join(stackDir, MESSAGES_READER_DIR_NAME, MESSAGES_READER_PRODUCT)

export type Mode = "dev" | "prod"
/** The platforms the stack tells apart; every other POSIX system is treated as linux. */
export type Platform = "darwin" | "win32" | "linux"

export const platformOf = (platform: string): Platform =>
  platform === "darwin" || platform === "win32" ? platform : "linux"

/** Path functions for `platform`, so a win32 config built on a Mac still has win32 paths. */
export const pathsFor = (platform: Platform) =>
  platform === "win32" ? win32 : posix
export type ProcessName = "gate" | "core" | "web"
/**
 * `single`: the owner's login agent runs the gate, core and web. `split`: the gate and core run
 * as LaunchDaemons under their own users (#70, `infra/host/plane.ts`), and the agent runs web only.
 */
export type Plane = "single" | "split"
export type Env = Readonly<Record<string, string | undefined>>

export const LOOPBACK = "127.0.0.1"

export const DEFAULTS = {
  /** The HTTPS port `tailscale serve` listens on for Eido (ADR 0004). */
  edgePort: 8443,
  webPort: 3000,
  /** Same as core's default; 8787 belongs to another app on the Mac (#372). */
  corePort: 8789,
  gatePort: 8791,
  /** The gate's read egress proxy on 127.0.0.1, started when a read connector is configured. */
  egressPort: 8792,
  /** llama-server's own default port (`infra/llama/config.ts`); core reads the model here unless told otherwise. */
  llamaPort: 8080,
  /** The second, smaller model's llama-server, when EIDO_LLAMA_SMALL_MODEL names one. */
  smallLlamaPort: 8082,
} as const

/** Environment variables that override a default; each is read in `buildStackConfig`. */
export const OVERRIDES = [
  "EIDO_STACK_DIR",
  "EIDO_STACK_LOG_DIR",
  "EIDO_STACK_PLANE",
  "EIDO_TAILNET_HOST",
  "EIDO_EDGE_PORT",
  "EIDO_WEB_PORT",
  "EIDO_CORE_PORT",
  "EIDO_GATE_PHONE_PORT",
  "EIDO_GATE_EGRESS_PORT",
  "EIDO_GATE_SIMPLEFIN",
  "EIDO_GATE_DATA_DIR",
  "EIDO_DATA_DIR",
  "EIDO_GATE_SOCKET",
  "EIDO_GATE_CONTROL_SOCKET",
  "EIDO_GATE_KEYCHAIN_PATH",
  "EIDO_PROFILE_AUDIT_EPOCH",
  "EIDO_FILE_HELPER_PATH",
  "EIDO_FILE_HELPER_SHA256",
  "EIDO_FILES_SYNC",
  "EIDO_WEBAUTHN_RP_ID",
  "EIDO_WEBAUTHN_ORIGIN",
  "EIDO_GOOGLE_REDIRECT_URI",
  "EIDO_GATE_PHONE_BASE_PATH",
  "EIDO_CORE_BASE_PATH",
  "EIDO_GATE_PHONE_ALLOWED_HOSTS",
  "EIDO_CORE_ALLOWED_HOSTS",
  // The second, smaller model (`llama use ID --small`): its profile id and its loopback port.
  "EIDO_LLAMA_SMALL_MODEL",
  "EIDO_LLAMA_SMALL_PORT",
  // `1`: eido asks GitHub once a day whether there is a newer version (infra/update).
  "EIDO_UPDATE_CHECK",
  // The one 1Password host `host plane` lets the gate reach (`infra/host/egress.ts`).
  "EIDO_OP_ACCOUNT_HOST",
] as const

/**
 * Settings the stack does not read itself but hands to one process when they are set and
 * non-empty, so a value from `stack.env` reaches it. None is a secret.
 */
export const PASS_THROUGH = {
  gate: [
    // Native code runs in the gate only; local setup selects the installed binary and its pin.
    "EIDO_EVENTKIT_HELPER",
    "EIDO_EVENTKIT_HELPER_SHA256",
    // Proton's `pass-cli`, which the gate runs to read a vendor's key (ADR 0021).
    "EIDO_PASS_CLI_PATH",
    "EIDO_PASS_CLI_SHA256",
    // The same for 1Password's `op` and Bitwarden's `bws`.
    "EIDO_OP_CLI_PATH",
    "EIDO_OP_CLI_SHA256",
    "EIDO_BWS_CLI_PATH",
    "EIDO_BWS_CLI_SHA256",
    "EIDO_BWS_SERVER_URL",
    // Web Push turns on in the gate when a subject is set; it also needs the Keychain vault.
    "EIDO_PUSH_VAPID_SUBJECT",
    "EIDO_PUSH_WINDOW_MS",
    // The native app's push (APNs, #1176) rides the Web Push settings above; the `.p8` key is
    // sealed in the vault by `connect apns`, never set here.
    "EIDO_APNS_TEAM_ID",
    "EIDO_APNS_KEY_ID",
    "EIDO_APNS_TOPIC",
    "EIDO_APNS_ENVIRONMENT",
    "EIDO_GOOGLE_CLIENT_ID",
    "EIDO_GMAIL_CLIENT_ID",
    "EIDO_GMAIL_READ_CLIENT_ID",
    "EIDO_DRIVE_CLIENT_ID",
    "EIDO_BRIDGE_HOST",
    "EIDO_BRIDGE_USERNAME",
    "EIDO_BRIDGE_IMAP_PORT",
    "EIDO_BRIDGE_SMTP_PORT",
    "EIDO_BRIDGE_TLS",
    "EIDO_BRIDGE_CERT_PATH",
    "EIDO_BRIDGE_CERT_SHA256",
    "EIDO_BRIDGE_SEARCH_FOLDERS",
    // Proton Calendar invitations go to this address; the gate offers no calendar writer
    // without one. The second name is the fallback (#946).
    "EIDO_PROTON_CALENDAR_OWNER_ADDRESS",
    "EIDO_OWNER_ADDRESS",
    // The development file vault: the only gate vault on Windows and Linux for now (ADR 0013).
    "EIDO_DEV_VAULT",
    "EIDO_GATE_VAULT_FILE",
    // Where the gate reaches the optional Headroom proxy. `host plane` reads the same two
    // settings for the pf rule on the gate user's loopback port, so they decide both (#1076).
    "EIDO_HEADROOM_URL",
    "EIDO_HEADROOM_SOCKET",
    // The remote assistant relay's loopback agent port and the surfaces it may offer (#1186).
    // `host plane` reads the URL for the pf rule on the gate user's loopback port, as above.
    "EIDO_ASSISTANT_RELAY_URL",
    "EIDO_ASSISTANT_SURFACES",
  ],
  core: [
    "EIDO_LLAMA_HOST",
    "EIDO_LLAMA_PORT",
    "EIDO_LLAMA_CHAT_TEMPLATE_KWARGS",
    // Which Apple calendars core reads through the gate (#751): `*` or a comma-separated id list.
    "EIDO_APPLE_CALENDARS",
    // Core verifies the signed role assertion from the web app (ADR 0010).
    "EIDO_CORE_ROLE_PUBLIC_KEY",
    // The Bridge account address (not a secret; the gate holds the password). Core registers no
    // Proton connector without it (#935).
    "EIDO_PROTON_USERNAME",
    // Inline JSON objects, not paths: reply obligations and the proactive card budget.
    "EIDO_REPLIES_CONFIG",
    "EIDO_TRIAGE_CONFIG",
    // Inline JSON object: how fast the extraction backfill reads, and whether it reads older documents.
    "EIDO_EXTRACTION_BACKFILL_CONFIG",
    // How many hours apart core asks Google Drive what changed (ADR 0014).
    "EIDO_DRIVE_CHECK_HOURS",
    // How many minutes apart core reads Things.
    "EIDO_THINGS_SYNC_MINUTES",
    // SimpleFIN read window in days and the local HH:MM daily sync time. They act only once
    // EIDO_SIMPLEFIN_PROXY_URL is set, which the stack does when EIDO_GATE_SIMPLEFIN=1 (#936).
    "EIDO_SIMPLEFIN_MAX_RANGE_DAYS",
    "EIDO_SIMPLEFIN_SYNC_TIME",
    "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES",
    "EIDO_DIGEST_SECTION_TOKENS",
  ],
} as const

/** `{ [name]: value }` for each name set and non-empty in `env`. */
function passThrough(
  env: Env,
  names: readonly string[]
): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of names) {
    const value = env[name]
    if (value !== undefined && value !== "") picked[name] = value
  }
  return picked
}

/** The path each process answers its health check on. */
export const HEALTH_PATHS = {
  gate: "/passkey/status",
  core: "/healthz",
  web: "/healthz",
} as const satisfies Record<ProcessName, string>

export const healthUrl = (name: ProcessName, port: number): string =>
  `http://${LOOPBACK}:${port}${HEALTH_PATHS[name]}`

/** The plane `EIDO_STACK_PLANE` selects; unset or empty is `single`. */
export function planeOf(env: Env): Plane {
  const value = env["EIDO_STACK_PLANE"]
  if (value === undefined || value === "" || value === "single") return "single"
  if (value === "split") return "split"
  throw new Error(
    `EIDO_STACK_PLANE must be single or split, not ${JSON.stringify(value)}`
  )
}

/** The gate's read egress proxy (#936): the port, and which of core's connectors it serves. */
export type EgressPlan = {
  port: number
  /** Core reads Gmail through the proxy: a Google or Gmail read client is configured. */
  gmail: boolean
  /** Core reads Drive through the proxy: a Google or Drive client is configured. */
  drive: boolean
  /** Core reads SimpleFIN through the proxy: `EIDO_GATE_SIMPLEFIN=1`. */
  simplefin: boolean
}

const set = (env: Env, name: string): boolean =>
  env[name] !== undefined && env[name] !== ""

/**
 * The egress proxy the stack runs, or undefined when no read connector is configured. The gate
 * refuses to start a read client without `EIDO_GATE_EGRESS_PORT`, and refuses the port without
 * a read client, so both follow from the same settings: a Google client id (`EIDO_GOOGLE_CLIENT_ID`
 * or a connector's own), or `EIDO_GATE_SIMPLEFIN=1`. The port is `EIDO_GATE_EGRESS_PORT`, else the
 * default. `EIDO_GATE_SIMPLEFIN=0` is the same as unset; the gate takes only 1.
 */
export function egressPlan(env: Env): EgressPlan | undefined {
  const google = set(env, "EIDO_GOOGLE_CLIENT_ID")
  const gmail = google || set(env, "EIDO_GMAIL_READ_CLIENT_ID")
  const drive = google || set(env, "EIDO_DRIVE_CLIENT_ID")
  const simplefin = env["EIDO_GATE_SIMPLEFIN"] === "1"
  if (!gmail && !drive && !simplefin) return undefined
  return {
    port: readPort(env, "EIDO_GATE_EGRESS_PORT", DEFAULTS.egressPort),
    gmail,
    drive,
    simplefin,
  }
}

/** The small model's port: `EIDO_LLAMA_SMALL_PORT`, else the default. */
export const smallLlamaPortOf = (env: Env): number =>
  readPort(env, "EIDO_LLAMA_SMALL_PORT", DEFAULTS.smallLlamaPort)

/** Why the small model's port cannot be used, or undefined: something else of eido's has it. */
export function smallPortProblem(env: Env): string | undefined {
  const others = [
    // Core refuses a main port that is no port; this only has to see a clash.
    set(env, "EIDO_LLAMA_PORT")
      ? Number(env["EIDO_LLAMA_PORT"])
      : DEFAULTS.llamaPort,
    readPort(env, "EIDO_WEB_PORT", DEFAULTS.webPort),
    readPort(env, "EIDO_CORE_PORT", DEFAULTS.corePort),
    readPort(env, "EIDO_GATE_PHONE_PORT", DEFAULTS.gatePort),
    egressPlan(env)?.port,
  ]
  return others.includes(smallLlamaPortOf(env))
    ? "EIDO_LLAMA_SMALL_PORT must differ from EIDO_LLAMA_PORT, EIDO_WEB_PORT, EIDO_CORE_PORT, EIDO_GATE_PHONE_PORT and EIDO_GATE_EGRESS_PORT"
    : undefined
}

/** Where the small model is served, or undefined when `EIDO_LLAMA_SMALL_MODEL` names none. */
export const smallLlamaPort = (env: Env): number | undefined =>
  set(env, "EIDO_LLAMA_SMALL_MODEL") ? smallLlamaPortOf(env) : undefined

export type ProcessSpec = {
  name: ProcessName
  cwd: string
  command: string
  args: string[]
  /** Variables set for this process on top of the inherited environment. */
  env: Record<string, string>
  port: number
  /** Answers when the process is up; any status below 500 counts. */
  healthUrl: string
  /** A substring of the process's command line, checked before a stop signals a pid from a pid file. */
  marker: string
  /** How long start waits for the health check before giving up. */
  readyTimeoutMs: number
}

/**
 * The supervisor's socket sits in a directory of its own below the run dir (#783). The plane split
 * (#70) grants the gate user an inherited ACL entry on that directory only, so it reaches the
 * socket and no other file in the run dir. The stack, the supervisor, the gate's
 * `EIDO_GATE_SUPERVISOR_SOCKET` and `infra/host/plane.ts` all name it through these.
 */
export const SUPERVISOR_DIR_NAME = "supervisor"
export const SUPERVISOR_SOCKET_NAME = "supervisor.sock"

export type StackConfig = {
  mode: Mode
  platform: Platform
  plane: Plane
  stackDir: string
  runDir: string
  logDir: string
  tailnetHost: string
  edgePort: number
  ports: { web: number; core: number; gate: number }
  /** The gate's read egress proxy port; undefined when no read connector is configured (#936). */
  egressPort: number | undefined
  gateSocket: string
  /** The URL to open once the serve routes are on. */
  url: string
  /** The `serve-routes` flags that describe this stack's routes. */
  serveFlags: string[]
  /** The processes the owner's stack starts, in start order: gate, core, web; web alone when split. */
  processes: ProcessSpec[]
  /** Directories created with mode 700 before start. */
  privateDirs: string[]
}

export type ConfigInput = {
  mode: Mode
  /**
   * The owner's uid, given when `pnpm install:messages-reader` has installed the reader on this
   * Mac: the gate is then told where it is (#1381). Unused on the split plane.
   */
  messagesReaderUid?: number
  /**
   * Defaults to `single`. Callers that build the stack for the stack's own commands pass
   * `planeOf(env)`; the plane generator builds the gate and core specs it installs and leaves
   * this out, so `EIDO_STACK_PLANE` in stack.env never removes them.
   */
  plane?: Plane
  /** Defaults to darwin for callers that run on macOS only, such as infra/backup. */
  platform?: Platform
  env: Env
  home: string
  repoRoot: string
  /** The node binary that runs the gate, core and Next. */
  nodePath: string
  /** The node's MagicDNS name; `EIDO_TAILNET_HOST` wins over it. */
  tailnetHost: string
}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i

const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"]
const TS_ENTRY = ["--import", "./src/ts-hooks.ts", "./src/main.ts"]

/** The value of `name` in `env`, or `fallback` when it is unset or empty. */
function read(
  env: Env,
  name: (typeof OVERRIDES)[number],
  fallback: string
): string {
  const value = env[name]
  return value === undefined || value === "" ? fallback : value
}

/** Like `read`, but an empty string is a real value (an empty base path means "no prefix"). */
function readAllowEmpty(
  env: Env,
  name: (typeof OVERRIDES)[number],
  fallback: string
): string {
  return env[name] ?? fallback
}

function readPort(
  env: Env,
  name: (typeof OVERRIDES)[number],
  fallback: number
): number {
  return parsePort(read(env, name, String(fallback)), name)
}

/** Host headers a backend on `port` answers: loopback by address and name, and the tailnet name. */
export function allowedHosts(
  port: number,
  tailnetHost: string,
  edgePort: number
): string {
  return [
    `${LOOPBACK}:${port}`,
    `localhost:${port}`,
    tailnetHost,
    `${tailnetHost}:${edgePort}`,
  ].join(",")
}

/**
 * Where the stack keeps data and logs before any override: Application Support and Logs on
 * macOS, %LOCALAPPDATA%\eido-dev on Windows, the XDG data and state dirs elsewhere.
 */
export function defaultDirs(
  platform: Platform,
  env: Env,
  home: string
): { stackDir: string; logDir: string } {
  const join = (...parts: string[]) => pathsFor(platform).join(...parts)
  const given = (name: string) => {
    const value = env[name]
    return value === undefined || value === "" ? undefined : value
  }
  switch (platform) {
    case "darwin":
      return {
        stackDir: join(home, "Library", "Application Support", "eido-dev"),
        logDir: join(home, "Library", "Logs", "eido-dev"),
      }
    case "win32": {
      const local = given("LOCALAPPDATA") ?? join(home, "AppData", "Local")
      const stackDir = join(local, "eido-dev")
      return { stackDir, logDir: join(stackDir, "logs") }
    }
    case "linux":
      return {
        stackDir: join(
          given("XDG_DATA_HOME") ?? join(home, ".local", "share"),
          "eido-dev"
        ),
        logDir: join(
          given("XDG_STATE_HOME") ?? join(home, ".local", "state"),
          "eido-dev",
          "logs"
        ),
      }
  }
}

/** The stack dir: EIDO_STACK_DIR, else the platform default. */
export const stackDirOf = (platform: Platform, env: Env, home: string) =>
  read(env, "EIDO_STACK_DIR", defaultDirs(platform, env, home).stackDir)

export const logDirOf = (platform: Platform, env: Env, home: string) =>
  read(env, "EIDO_STACK_LOG_DIR", defaultDirs(platform, env, home).logDir)

export const pidFilePath = (config: StackConfig, name: ProcessName): string =>
  pathsFor(config.platform).join(config.runDir, `${name}.pid`)

/**
 * What the stack remembers of its last start, in the run directory: the commit it runs, why the
 * last start failed, what `heal` still owes (heal-state.ts), the setting that is being tried and
 * why the last one was put back (setup-routes.ts), and whether the owner wants the serve routes (cli.ts,
 * `routesMark`).
 */
export type RunFile =
  | "running-commit"
  | "start-failed"
  | "heal.json"
  | "setting-trying"
  | "setting-put-back"
  | "serve-routes"

export const runFilePath = (config: StackConfig, name: RunFile): string =>
  pathsFor(config.platform).join(config.runDir, name)

export const logFilePath = (config: StackConfig, name: ProcessName): string =>
  pathsFor(config.platform).join(config.logDir, `${name}.log`)

export function buildStackConfig(input: ConfigInput): StackConfig {
  const { env, mode, repoRoot, platform = "darwin", plane = "single" } = input
  if (plane === "split" && platform !== "darwin")
    throw new Error(
      "EIDO_STACK_PLANE=split needs the macOS plane split (#70); there is none on this platform"
    )
  const join = (...parts: string[]) => pathsFor(platform).join(...parts)
  const tailnetHost = read(env, "EIDO_TAILNET_HOST", input.tailnetHost)
  if (!HOSTNAME.test(tailnetHost))
    throw new Error(
      `EIDO_TAILNET_HOST must be a host name, not ${JSON.stringify(tailnetHost)}`
    )
  const edgePort = readPort(env, "EIDO_EDGE_PORT", DEFAULTS.edgePort)
  const ports = {
    web: readPort(env, "EIDO_WEB_PORT", DEFAULTS.webPort),
    core: readPort(env, "EIDO_CORE_PORT", DEFAULTS.corePort),
    gate: readPort(env, "EIDO_GATE_PHONE_PORT", DEFAULTS.gatePort),
  }
  if (new Set(Object.values(ports)).size !== 3)
    throw new Error(
      "EIDO_WEB_PORT, EIDO_CORE_PORT and EIDO_GATE_PHONE_PORT must differ"
    )

  const egress = egressPlan(env)
  if (egress !== undefined && Object.values(ports).includes(egress.port))
    throw new Error(
      "EIDO_GATE_EGRESS_PORT must differ from EIDO_WEB_PORT, EIDO_CORE_PORT and EIDO_GATE_PHONE_PORT"
    )

  const smallLlama = smallLlamaPort(env)
  const clash = smallLlama === undefined ? undefined : smallPortProblem(env)
  if (clash !== undefined) throw new Error(clash)

  const dirs = defaultDirs(platform, env, input.home)
  const stackDir = read(env, "EIDO_STACK_DIR", dirs.stackDir)
  const logDir = read(env, "EIDO_STACK_LOG_DIR", dirs.logDir)
  const runDir = join(stackDir, "run")
  const gateDataDir = read(env, "EIDO_GATE_DATA_DIR", join(stackDir, "gate"))
  const coreDataDir = read(env, "EIDO_DATA_DIR", join(stackDir, "core"))
  // The gate listens on a Unix socket on macOS and Linux, a named pipe on Windows (ADR 0003).
  const socket = (name: string) =>
    platform === "win32"
      ? `\\\\.\\pipe\\eido-dev-${name}`
      : join(runDir, `${name}.sock`)
  const gateSocket = read(env, "EIDO_GATE_SOCKET", socket("gate-data-plane"))
  const controlSocket = read(
    env,
    "EIDO_GATE_CONTROL_SOCKET",
    socket("gate-control")
  )
  // URL.origin drops a default port, as browsers do when they report the origin.
  const url = new URL(`https://${tailnetHost}:${edgePort}/`)

  const watch = mode === "dev" ? ["--watch"] : []
  // The Eido Helper runs as its own LaunchAgent on a socket in the run dir (#1263, ADR 0020); the
  // gate connects there once the Helper is installed and pinned. `pnpm install:eventkit-helper`
  // loads the agent on the same path.
  const eventKitAgent =
    platform === "darwin" && (env["EIDO_EVENTKIT_HELPER"] ?? "") !== ""
  const messagesReaderUid =
    platform === "darwin" && plane === "single"
      ? input.messagesReaderUid
      : undefined

  const gate: ProcessSpec = {
    name: "gate",
    cwd: join(repoRoot, "packages", "gate"),
    command: input.nodePath,
    args: [...watch, ...NODE_FLAGS, ...TS_ENTRY],
    env: {
      ...(env["EIDO_FILE_HELPER_PATH"] === undefined
        ? {}
        : { EIDO_FILE_HELPER_PATH: env["EIDO_FILE_HELPER_PATH"] }),
      ...(env["EIDO_FILE_HELPER_SHA256"] === undefined
        ? {}
        : { EIDO_FILE_HELPER_SHA256: env["EIDO_FILE_HELPER_SHA256"] }),
      EIDO_GATE_DATA_DIR: gateDataDir,
      EIDO_GATE_SOCKET: gateSocket,
      EIDO_GATE_CONTROL_SOCKET: controlSocket,
      // The supervisor's socket (#659), in its own directory (#783); the gate relays its admin
      // routes there.
      EIDO_GATE_SUPERVISOR_SOCKET: join(
        runDir,
        SUPERVISOR_DIR_NAME,
        SUPERVISOR_SOCKET_NAME
      ),
      ...(eventKitAgent
        ? { EIDO_EVENTKIT_HELPER_SOCKET: eventKitHelperSocket(runDir) }
        : {}),
      ...(messagesReaderUid === undefined
        ? {}
        : {
            [MESSAGES_READER_SOCKET_ENV]: loginReaderSocket(runDir),
            [MESSAGES_READER_UID_ENV]: String(messagesReaderUid),
          }),
      ...(env["EIDO_PROFILE_AUDIT_EPOCH"] === undefined
        ? {}
        : { EIDO_PROFILE_AUDIT_EPOCH: env["EIDO_PROFILE_AUDIT_EPOCH"] }),
      ...(env["EIDO_GATE_KEYCHAIN_PATH"] === undefined ||
      env["EIDO_GATE_KEYCHAIN_PATH"] === ""
        ? {}
        : { EIDO_GATE_KEYCHAIN_PATH: env["EIDO_GATE_KEYCHAIN_PATH"] }),
      // Web Push turns on in the gate when a subject is set; it also needs the Keychain vault.
      ...passThrough(env, PASS_THROUGH.gate),
      // The read egress proxy (#936): the port with a read client, SimpleFIN on its own flag.
      ...(egress === undefined
        ? {}
        : {
            EIDO_GATE_EGRESS_PORT: String(egress.port),
            ...(egress.simplefin ? { EIDO_GATE_SIMPLEFIN: "1" } : {}),
          }),
      EIDO_WEBAUTHN_RP_ID: read(env, "EIDO_WEBAUTHN_RP_ID", tailnetHost),
      EIDO_WEBAUTHN_ORIGIN: read(env, "EIDO_WEBAUTHN_ORIGIN", url.origin),
      // Google returns the browser to the gate's callback through the edge's /api/gate mount (#662).
      EIDO_GOOGLE_REDIRECT_URI: read(
        env,
        "EIDO_GOOGLE_REDIRECT_URI",
        new URL("/api/gate/connect/google/callback", url).toString()
      ),
      EIDO_GATE_PHONE_HOST: LOOPBACK,
      EIDO_GATE_PHONE_PORT: String(ports.gate),
      // Empty: tailscale serve strips the /api/gate mount prefix (measured, #178).
      EIDO_GATE_PHONE_BASE_PATH: readAllowEmpty(
        env,
        "EIDO_GATE_PHONE_BASE_PATH",
        ""
      ),
      EIDO_GATE_PHONE_ALLOWED_HOSTS: read(
        env,
        "EIDO_GATE_PHONE_ALLOWED_HOSTS",
        allowedHosts(ports.gate, tailnetHost, edgePort)
      ),
    },
    port: ports.gate,
    healthUrl: healthUrl("gate", ports.gate),
    marker: "src/main.ts",
    readyTimeoutMs: 30_000,
  }
  const core: ProcessSpec = {
    name: "core",
    cwd: join(repoRoot, "packages", "core"),
    command: input.nodePath,
    args: [...watch, ...NODE_FLAGS, ...TS_ENTRY],
    env: {
      ...(env["EIDO_FILES_SYNC"] === undefined
        ? {}
        : { EIDO_FILES_SYNC: env["EIDO_FILES_SYNC"] }),
      // Core talks to the local model on loopback unless the owner points it elsewhere; without
      // both settings Ask, voice and proposals stay off though llama-server runs.
      EIDO_LLAMA_HOST: LOOPBACK,
      EIDO_LLAMA_PORT: String(DEFAULTS.llamaPort),
      ...passThrough(env, PASS_THROUGH.core),
      // Only with a small model: core takes the port alone as the sign that there is one.
      ...(smallLlama === undefined
        ? {}
        : { EIDO_LLAMA_SMALL_PORT: String(smallLlama) }),
      // Core reads through the gate's proxy on loopback, the same one for each connector (#936).
      ...(egress?.gmail === true
        ? { EIDO_GMAIL_PROXY_URL: `http://${LOOPBACK}:${egress.port}` }
        : {}),
      ...(egress?.drive === true
        ? { EIDO_DRIVE_PROXY_URL: `http://${LOOPBACK}:${egress.port}` }
        : {}),
      ...(egress?.simplefin === true
        ? { EIDO_SIMPLEFIN_PROXY_URL: `http://${LOOPBACK}:${egress.port}` }
        : {}),
      EIDO_DATA_DIR: coreDataDir,
      EIDO_GATE_SOCKET: gateSocket,
      EIDO_CORE_HOST: LOOPBACK,
      EIDO_CORE_PORT: String(ports.core),
      // Empty: tailscale serve strips the /api/core mount prefix (measured, #178).
      EIDO_CORE_BASE_PATH: readAllowEmpty(env, "EIDO_CORE_BASE_PATH", ""),
      EIDO_CORE_ALLOWED_HOSTS: read(
        env,
        "EIDO_CORE_ALLOWED_HOSTS",
        allowedHosts(ports.core, tailnetHost, edgePort)
      ),
    },
    port: ports.core,
    healthUrl: healthUrl("core", ports.core),
    marker: "src/main.ts",
    readyTimeoutMs: 30_000,
  }
  const web: ProcessSpec = {
    name: "web",
    cwd: join(repoRoot, "apps", "web"),
    command: input.nodePath,
    args: [
      join(
        repoRoot,
        "apps",
        "web",
        "node_modules",
        "next",
        "dist",
        "bin",
        "next"
      ),
      mode === "dev" ? "dev" : "start",
      "-H",
      LOOPBACK,
      "-p",
      String(ports.web),
    ],
    // EIDO_TAILNET_HOST is read by next.config.ts: it lets `next dev` serve HMR and dev assets to
    // the tailnet origin. Split: the gate is the plane's, and the agent's environment carries
    // none of stack.env, so web is told where it listens (apps/web/lib/auth/web-session.ts).
    env: {
      EIDO_TAILNET_HOST: tailnetHost,
      // Prod serves a copy of the build, so a later build never empties what it serves (web-build.ts).
      ...(mode === "prod" ? { EIDO_WEB_DIST_DIR: WEB_LIVE_DIR } : {}),
      ...(plane === "split"
        ? {
            EIDO_GATE_PHONE_HOST: LOOPBACK,
            EIDO_GATE_PHONE_PORT: String(ports.gate),
          }
        : {}),
    },
    port: ports.web,
    healthUrl: healthUrl("web", ports.web),
    marker: "next",
    // `next dev` compiles the first page on the first request.
    readyTimeoutMs: mode === "dev" ? 180_000 : 60_000,
  }

  return {
    mode,
    platform,
    plane,
    stackDir,
    runDir,
    logDir,
    tailnetHost,
    edgePort,
    ports,
    egressPort: egress?.port,
    gateSocket,
    url: url.href,
    serveFlags: [
      "--port",
      String(edgePort),
      "--web-port",
      String(ports.web),
      "--core-port",
      String(ports.core),
      "--gate-port",
      String(ports.gate),
    ],
    processes: plane === "split" ? [web] : [gate, core, web],
    // Split: the gate's and core's data dirs are the plane's, so the owner's stack makes none.
    privateDirs:
      plane === "split"
        ? [stackDir, runDir, logDir]
        : [
            stackDir,
            runDir,
            gateDataDir,
            coreDataDir,
            logDir,
            ...(eventKitAgent ? [join(runDir, EVENTKIT_AGENT_DIR)] : []),
            ...(messagesReaderUid === undefined
              ? []
              : [join(runDir, MESSAGES_READER_DIR_NAME)]),
          ],
  }
}
