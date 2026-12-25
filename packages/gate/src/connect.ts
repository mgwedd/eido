import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { CONTROL_SOCKET_ENV } from "./enrol-code"
import { BRIDGE_PASSWORD_KEY } from "./internal/bridge/bridge"
import {
  PROTON_CALENDAR_CONNECTOR,
  PROTON_CONNECTOR,
} from "./internal/bridge/config"
import {
  createConnectClient,
  GateRequestError,
  GateUnavailableError,
} from "./internal/client"
import type {
  GateConnectorHealth,
  GateGoogleConnectFlow,
  GateGoogleConnectStarted,
} from "@eido/schemas"
import type { FlowFailure, GoogleTarget } from "./internal/google-connect"
import { promptHidden } from "./internal/connect/prompt"
import { claimSimpleFin } from "./internal/connect/simplefin-claim"
import type { ClaimResult } from "./internal/connect/simplefin-claim"
import { GMAIL_CONNECTOR } from "./internal/gmail-writers"
import { APNS_KEY, isApnsKey } from "./internal/push-apns"
import { APPLE_CONNECTOR } from "./internal/apple/apple-routes"
import { THINGS_CONNECTOR } from "./internal/things/things-routes"
import { MESSAGES_CONNECTOR } from "./internal/messages/destinations"
import type { Vault } from "./internal/vault/vault"
import {
  createVault,
  DRIVE_CONNECTOR,
  SIMPLEFIN_CONNECTOR,
  vaultConfig,
} from "./main"

// `pnpm --filter @eido/gate connect <connector>`: run on the Mac, as the gate user, to connect
// or reconnect a connector (#98). Gmail's compose client, Gmail's read client (`gmail-read`,
// #529) and Drive's read client (#516) sign in through Google in the browser: the running gate
// starts the flow over its control socket and holds the PKCE verifier, and Google redirects to
// the gate's own callback on the tailnet name (#662), the same flow the web app uses. The
// command prompts for the client secret only when the gate's vault has none, opens the consent
// page and waits for the gate's outcome. The Proton connectors take the Bridge password at a
// no-echo prompt. SimpleFIN (#51) takes a setup token at a no-echo prompt and claims the access
// URL from beta-bridge.simplefin.org. The credential goes to the gate vault and nowhere else: it is
// never printed, logged, passed in argv or env, or written to a file. Then the gate checks the
// connector, audits the connect with hashes only, and this prints the connector's health. Things
// Apple Calendar & Reminders and Messages take no credential: for them the command only asks the
// gate to turn the connector on and check it (on a first run the gate pins it from its reviewed manifest,
// #1218). `connect all` goes through every connector (#1385). The runbook is infra/connectors.md.

/** The command's name for Gmail's read client; the gate checks it as the `gmail` connector. */
const GMAIL_READ_TARGET = "gmail-read"
/** The command's name for the native app's APNs provider key (#1176); it is no connector. */
const APNS_TARGET = "apns"
const TARGETS = [
  APNS_TARGET,
  GMAIL_CONNECTOR,
  GMAIL_READ_TARGET,
  DRIVE_CONNECTOR,
  PROTON_CONNECTOR,
  PROTON_CALENDAR_CONNECTOR,
  SIMPLEFIN_CONNECTOR,
  THINGS_CONNECTOR,
  APPLE_CONNECTOR,
  MESSAGES_CONNECTOR,
] as const
/** Connectors with no credential: the command asks the gate to turn them on and check them. */
const NO_CREDENTIAL: readonly string[] = [
  THINGS_CONNECTOR,
  APPLE_CONNECTOR,
  MESSAGES_CONNECTOR,
]

/** What to do when the gate has no Eido Helper pinned, so it cannot check Apple. */
export const APPLE_HELPER_HINT =
  "The gate has no Eido Helper for Calendar and Reminders. Run pnpm install:eventkit-helper, put the two lines it prints in stack.env (the path is in its output), restart the stack, then run connect again. See apps/helper/README.md."
/** What to do when nothing answers on the Eido Helper's socket: its LaunchAgent is not running (#1263). */
export const APPLE_AGENT_HINT =
  "The Eido Helper is not running. Run pnpm install:eventkit-helper to load its LaunchAgent (com.eido.eventkit-helper), check it with launchctl print gui/$(id -u)/com.eido.eventkit-helper, then run connect again. Under the plane split, sign in to the Mac first."
/** What to do when macOS refuses Calendar or Reminders: the grant belongs to eido-helper (#1263). */
export const APPLE_REFUSED_HINT =
  "macOS refused Calendar or Reminders access to eido-helper. Run pnpm install:eventkit-helper --authorize, allow eido-helper when macOS asks (or in System Settings, Privacy & Security), then run connect again."
/** The Messages reader's states in plain words, as the check saw them (ADR 0017). */
export const MESSAGES_NOT_SET_UP_HINT =
  "The gate has no Messages reader. Run pnpm install:messages-reader, which installs it and restarts the stack, then run connect again."
export const MESSAGES_NOT_RUNNING_HINT =
  "The Messages reader is not running. Run pnpm install:messages-reader to load its LaunchAgent (com.eido.messages.reader), then run connect again."
export const MESSAGES_NO_ACCESS_HINT =
  "The Messages reader has no Full Disk Access. In System Settings, Privacy & Security, Full Disk Access, turn on eido-messages-reader (pnpm install:messages-reader opens that pane and shows the file), then run connect again."
export const MESSAGES_READY_LINE =
  "The Messages reader can read. Now choose the conversations Eido may read in the app; until you do, nothing is read."
type Target = (typeof TARGETS)[number]
/** The argument that goes through every connector in turn. */
const ALL = "all"
const USAGE = `usage: pnpm --filter @eido/gate connect <${ALL}|${TARGETS.join("|")}>`
/** How long the browser sign-in may take before the command stops waiting. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** How long the gate may leave status requests unanswered: it can be slow while it checks the new grant. */
const UNANSWERED_LIMIT_MS = 30_000

/** One Google OAuth client the command signs in, as the gate names it. */
type GoogleClient = {
  target: GoogleTarget
  connector: string
  /** The product named in messages: "Gmail", "Drive". */
  label: string
  /** What the stored grant is called in the confirmation line. */
  credential: string
}

const GOOGLE_CLIENTS = {
  [GMAIL_CONNECTOR]: {
    target: "gmail",
    connector: GMAIL_CONNECTOR,
    label: "Gmail",
    credential: "Gmail credential",
  },
  [GMAIL_READ_TARGET]: {
    target: "gmail-read",
    connector: GMAIL_CONNECTOR,
    label: "Gmail",
    credential: "Gmail read credential",
  },
  [DRIVE_CONNECTOR]: {
    target: "drive",
    connector: DRIVE_CONNECTOR,
    label: "Drive",
    credential: "Drive credential",
  },
} as const satisfies Record<string, GoogleClient>

const googleClient = (name: Target): GoogleClient | undefined =>
  name === GMAIL_CONNECTOR ||
  name === GMAIL_READ_TARGET ||
  name === DRIVE_CONNECTOR
    ? GOOGLE_CLIENTS[name]
    : undefined

export type ConnectIo = {
  out: (line: string) => void
  err: (line: string) => void
  /** Asks for a secret without echoing it; undefined when none was given. */
  prompt: (question: string) => Promise<string | undefined>
  openBrowser: (url: string) => void
}

export type ConnectDeps = {
  /** The vault to write; by default the one the environment selects, as the gate does. */
  vault?: Vault
  fetch?: typeof fetch
  signInTimeoutMs?: number
  /** How long the gate may leave the sign-in's status unanswered; default 30 s. */
  unansweredLimitMs?: number
  /** How often the command asks the gate whether the sign-in finished; default 1 s. */
  pollMs?: number
  /** Reads the APNs `.p8` file; by default the file system. */
  readFile?: (path: string) => Promise<string>
}

const isTarget = (name: string): name is Target =>
  TARGETS.some((target) => target === name)

const failureMessage = (reason: FlowFailure, label: string): string =>
  ({
    denied: "Google did not grant access",
    invalid_callback: "The sign-in answer carried no authorization code",
    token_endpoint_unreachable: "Google's token endpoint could not be reached",
    token_endpoint_refused: "Google refused the authorization code",
    no_refresh_token: "Google returned no refresh token",
    removed: `${label} was removed while the sign-in was open`,
    scope_not_granted: `The ${label} permission was not granted; tick it on the consent screen`,
  })[reason]

type Step =
  { ok: true; health?: GateConnectorHealth } | { ok: false; status: number }

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

type ConnectClient = ReturnType<typeof createConnectClient>

/** Asks the gate to start the sign-in, giving the client secret only when the gate has none. */
async function startGoogle(
  google: GoogleClient,
  client: ConnectClient,
  io: ConnectIo
): Promise<GateGoogleConnectStarted | undefined> {
  try {
    return await client.googleStart({ target: google.target })
  } catch (error) {
    if (
      !(error instanceof GateRequestError) ||
      error.code !== "client_secret_required"
    )
      throw error
  }
  const clientSecret = await io.prompt(
    "Google OAuth client secret (not shown): "
  )
  if (clientSecret === undefined || clientSecret === "") {
    io.err("No client secret was given. Nothing was stored.")
    return undefined
  }
  return client.googleStart({ target: google.target, clientSecret })
}

/**
 * Google sign-in through the gate (#662): the gate holds the PKCE verifier and receives Google's
 * redirect on its own callback, so this only opens the consent page and waits for the outcome.
 */
async function connectGoogle(
  google: GoogleClient,
  client: ConnectClient,
  io: ConnectIo,
  deps: ConnectDeps
): Promise<Step> {
  let started: GateGoogleConnectStarted | undefined
  try {
    started = await startGoogle(google, client, io)
  } catch (error) {
    io.err(
      `The gate could not start the ${google.label} sign-in: ${error instanceof Error ? error.message : String(error)}`
    )
    return { ok: false, status: 1 }
  }
  if (started === undefined) return { ok: false, status: 1 }
  io.out("Sign in to Google at this address (opening it in the browser):")
  io.out(started.authorizationUrl)
  io.openBrowser(started.authorizationUrl)
  const deadline = Date.now() + (deps.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS)
  let answeredAt = Date.now()
  for (;;) {
    let outcome: GateGoogleConnectFlow
    try {
      outcome = await client.googleFlow(started.flow)
      answeredAt = Date.now()
    } catch (error) {
      if (
        error instanceof GateUnavailableError &&
        Date.now() - answeredAt <
          (deps.unansweredLimitMs ?? UNANSWERED_LIMIT_MS)
      ) {
        await wait(deps.pollMs ?? 1000)
        continue
      }
      io.err(
        error instanceof GateRequestError && error.status === 404
          ? "The sign-in expired before it finished. Nothing was stored."
          : `The gate did not answer about the sign-in: ${error instanceof Error ? error.message : String(error)}`
      )
      return { ok: false, status: 1 }
    }
    if (outcome.status === "connected") {
      io.out(`Stored the ${google.credential} in the gate vault.`)
      return {
        ok: true,
        ...(outcome.health === undefined ? {} : { health: outcome.health }),
      }
    }
    if (outcome.status === "failed") {
      io.err(
        `${failureMessage(outcome.reason ?? "token_endpoint_refused", google.label)}. Nothing was stored.`
      )
      return { ok: false, status: 1 }
    }
    if (Date.now() >= deadline) {
      io.err("No sign-in arrived in time. Nothing was stored.")
      return { ok: false, status: 1 }
    }
    await wait(deps.pollMs ?? 1000)
  }
}

async function connectBridge(vault: Vault, io: ConnectIo): Promise<Step> {
  const password = await io.prompt(
    "Bridge password, from the Bridge app (not shown): "
  )
  if (password === undefined || password === "") {
    io.err("No password was given. Nothing was stored.")
    return { ok: false, status: 1 }
  }
  await vault.set(BRIDGE_PASSWORD_KEY, password)
  io.out("Stored the Bridge password in the gate vault.")
  return { ok: true }
}

const CLAIM_MESSAGES = {
  invalid_token: "That is not a SimpleFIN setup token",
  host_refused:
    "The setup token points somewhere other than beta-bridge.simplefin.org, so it was refused",
  claim_unreachable: "SimpleFIN Bridge could not be reached",
  claim_refused:
    "SimpleFIN Bridge refused the setup token; it may have been claimed already",
  claim_forbidden:
    "SimpleFIN Bridge says the setup token was already claimed, possibly by someone else; treat it as compromised, disable it in the Bridge account and create a new one",
  invalid_access_url: "SimpleFIN Bridge did not answer with an access URL",
} as const satisfies Record<
  Extract<ClaimResult, { ok: false }>["reason"],
  string
>

async function connectSimpleFin(
  vault: Vault,
  io: ConnectIo,
  deps: ConnectDeps
): Promise<Step> {
  const token = await io.prompt("SimpleFIN setup token (not shown): ")
  if (token === undefined || token.trim() === "") {
    io.err("No setup token was given. Nothing was stored.")
    return { ok: false, status: 1 }
  }
  const claimed = await claimSimpleFin(token, deps.fetch ?? fetch)
  if (!claimed.ok) {
    io.err(`${CLAIM_MESSAGES[claimed.reason]}. Nothing was stored.`)
    return { ok: false, status: 1 }
  }
  await vault.set(
    { connector: SIMPLEFIN_CONNECTOR, kind: "api_key", client: "read" },
    claimed.accessUrl
  )
  io.out("Stored the SimpleFIN access credential in the gate vault.")
  return { ok: true }
}

/**
 * Seals the APNs provider key (#1176) into the gate vault. Apple issues the `.p8` file once, so
 * this takes its path at a no-echo prompt, checks it is an EC P-256 key (the only kind APNs token
 * auth takes) and stores its contents. It prints no part of the key. It needs no running gate: the
 * key is no connector, and the gate reads it when it next starts with the APNs settings.
 */
async function connectApns(
  vault: Vault,
  io: ConnectIo,
  deps: ConnectDeps
): Promise<number> {
  const path = (
    await io.prompt("Path to the AuthKey_<id>.p8 file from Apple (not shown): ")
  )?.trim()
  if (path === undefined || path === "") {
    io.err("No path was given. Nothing was stored.")
    return 1
  }
  let pem: string
  try {
    pem = await (deps.readFile ?? ((file) => readFile(file, "utf8")))(path)
  } catch {
    io.err("That file could not be read. Nothing was stored.")
    return 1
  }
  if (!isApnsKey(pem)) {
    io.err("That file is not an EC P-256 private key. Nothing was stored.")
    return 1
  }
  await vault.set(APNS_KEY, pem)
  io.out("Stored the APNs provider key in the gate vault.")
  io.out(
    "Delete the .p8 file now; the gate holds the only copy it needs. Then set EIDO_APNS_TEAM_ID, EIDO_APNS_KEY_ID and EIDO_APNS_TOPIC and restart the gate."
  )
  return 0
}

function selectVault(
  env: Readonly<Record<string, string | undefined>>,
  io: ConnectIo
): Vault | undefined {
  try {
    const config = vaultConfig(env)
    if (config !== undefined) return createVault(config)
    io.err(
      "connect needs EIDO_GATE_KEYCHAIN_PATH, or EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE, as the gate has"
    )
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
  }
  return undefined
}

/**
 * What `connect all` goes through, in order: the ones with nothing to type first, Messages last
 * because it ends in the app. Both Gmail grants are the one `gmail` connector. The APNs key is no
 * connector and is left out.
 */
const EVERY_CONNECTOR = [
  { name: THINGS_CONNECTOR, targets: [THINGS_CONNECTOR] },
  { name: APPLE_CONNECTOR, targets: [APPLE_CONNECTOR] },
  { name: GMAIL_CONNECTOR, targets: [GMAIL_CONNECTOR, GMAIL_READ_TARGET] },
  { name: DRIVE_CONNECTOR, targets: [DRIVE_CONNECTOR] },
  { name: SIMPLEFIN_CONNECTOR, targets: [SIMPLEFIN_CONNECTOR] },
  { name: PROTON_CONNECTOR, targets: [PROTON_CONNECTOR] },
  { name: PROTON_CALENDAR_CONNECTOR, targets: [PROTON_CALENDAR_CONNECTOR] },
  { name: MESSAGES_CONNECTOR, targets: [MESSAGES_CONNECTOR] },
] as const

const NOT_SET_UP: Readonly<Partial<Record<string, string>>> = {
  [APPLE_CONNECTOR]: "run pnpm install:eventkit-helper",
  [SIMPLEFIN_CONNECTOR]:
    "put EIDO_GATE_SIMPLEFIN=1 in stack.env and restart the stack",
  [MESSAGES_CONNECTOR]: "run pnpm install:messages-reader",
}

/** A connector's health in a few words; `healthy` is the only pass. */
async function healthOf(name: string, client: ConnectClient): Promise<string> {
  const { connectors } = await client.connected(name)
  const row = connectors.find((connector) => connector.name === name)
  if (row?.unavailable !== undefined) return `not reached (${row.unavailable})`
  if (row === undefined || row.health === "healthy")
    return row?.health ?? "unknown"
  return `${row.health}${row.lastError === undefined ? "" : ` (${row.lastError})`}`
}

/**
 * Goes through every connector: a healthy one is left alone, one the gate has no settings for is
 * named, and any other is connected as `connect <name>` does, after Return for those that need a
 * credential, because a failed check can also be a service that is down. One that fails does not
 * stop the next.
 */
async function connectAll(
  client: ConnectClient,
  vault: Vault,
  io: ConnectIo,
  deps: ConnectDeps
): Promise<number> {
  const summary: string[] = []
  let failed = false
  for (const { name, targets } of EVERY_CONNECTOR) {
    let result: string
    try {
      result = await healthOf(name, client)
      if (result !== "healthy") {
        io.out(`${name}: ${result}`)
        const answer = NO_CREDENTIAL.includes(name)
          ? ""
          : await io.prompt(
              `Press Return to connect ${name}, or type s and Return to skip it: `
            )
        if (answer?.trim() === "") {
          for (const target of targets)
            await storeCredential(target, client, vault, io, deps)
          result =
            (await checkConnector(name, client, io)) === 0
              ? "healthy"
              : "not connected; what to do is above"
        } else result = `skipped, ${result}`
      }
    } catch (error) {
      if (!(error instanceof GateRequestError)) {
        io.err(`The gate stopped answering at ${name}. Run this again.`)
        return 1
      }
      // No probe for it: this gate has no settings for the connector.
      if (error.status === 503 && error.code === "unavailable") {
        const hint = NOT_SET_UP[name] ?? "see infra/connectors.md"
        summary.push(`${name}: not set up on this Mac; ${hint}`)
        continue
      }
      result = `could not be checked: ${error.message}`
    }
    failed ||= result !== "healthy"
    summary.push(`${name}: ${result}`)
  }
  io.out("")
  for (const line of summary) io.out(line)
  return failed ? 1 : 0
}

/**
 * Connects one connector, or with `all` each one that is not healthy. Returns the process exit
 * status: 0 only when it, or with `all` every one set up on this Mac, ends healthy.
 */
export async function connect(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: ConnectIo,
  deps: ConnectDeps = {}
): Promise<number> {
  const [target, ...rest] = args
  if (
    target === undefined ||
    rest.length > 0 ||
    !(target === ALL || isTarget(target))
  ) {
    io.err(USAGE)
    return 2
  }
  if (target === APNS_TARGET) {
    const apnsVault = deps.vault ?? selectVault(env, io)
    return apnsVault === undefined ? 2 : connectApns(apnsVault, io, deps)
  }
  const socketPath = env[CONTROL_SOCKET_ENV] ?? ""
  if (socketPath === "") {
    io.err(`${CONTROL_SOCKET_ENV} is not set`)
    return 2
  }
  const google = target === ALL ? undefined : googleClient(target)
  // The connector the gate pins and checks: both Gmail clients are the `gmail` connector.
  const name = google?.connector ?? target
  const noCredential = NO_CREDENTIAL.includes(target)
  // Google credentials go to the vault through the gate; the others are sealed here.
  const vault =
    google === undefined && !noCredential
      ? (deps.vault ?? selectVault(env, io))
      : undefined
  if (google === undefined && !noCredential && vault === undefined) return 2
  const client = createConnectClient({ socketPath })
  // Check the gate before asking for any secret: it must be running to check the connector
  // afterwards. A connector with no pin is pinned by the gate on that check (#1218).
  try {
    await client.health()
  } catch (error) {
    io.err(
      error instanceof GateUnavailableError
        ? `The gate is not reachable at ${socketPath}. Start it first.`
        : `The gate could not read connector health: ${error instanceof Error ? error.message : String(error)}`
    )
    return 1
  }
  if (target === ALL)
    return vault === undefined ? 2 : await connectAll(client, vault, io, deps)
  const stored = await storeCredential(target, client, vault, io, deps)
  if (!stored.ok) return stored.status
  return await checkConnector(name, client, io, stored.health)
}

/** Takes the target's credential, if it has one, and stores it. */
async function storeCredential(
  target: Exclude<Target, typeof APNS_TARGET>,
  client: ConnectClient,
  vault: Vault | undefined,
  io: ConnectIo,
  deps: ConnectDeps
): Promise<Step> {
  const google = googleClient(target)
  if (google !== undefined) return connectGoogle(google, client, io, deps)
  if (NO_CREDENTIAL.includes(target)) return { ok: true }
  if (vault === undefined) return { ok: false, status: 2 }
  return target === SIMPLEFIN_CONNECTOR
    ? connectSimpleFin(vault, io, deps)
    : connectBridge(vault, io)
}

/** Has the gate check a connector and prints its health. Returns 0 only when it is healthy. */
async function checkConnector(
  name: string,
  client: ConnectClient,
  io: ConnectIo,
  health?: GateConnectorHealth
): Promise<number> {
  const noCredential = NO_CREDENTIAL.includes(name)
  try {
    // The gate checks a Google connector itself once the grant is stored.
    const checked = health ?? (await client.connected(name))
    const row = checked.connectors.find((connector) => connector.name === name)
    // A probe that reached nothing on the Mac leaves the breaker as it was (often healthy) and
    // only sets `unavailable`, so that mark is not a pass.
    if (row?.health === "healthy" && row.unavailable === undefined) {
      io.out(`${name}: healthy`)
      if (name === MESSAGES_CONNECTOR) io.out(MESSAGES_READY_LINE)
      return 0
    }
    io.out(
      row?.unavailable !== undefined
        ? `${name}: not reached (${row.unavailable})`
        : `${name}: ${row?.health ?? "unknown"}${row?.lastError === undefined ? "" : ` (${row.lastError})`}`
    )
    if (name === MESSAGES_CONNECTOR) {
      if (row?.lastError === "auth_failed") io.out(MESSAGES_NO_ACCESS_HINT)
      else if (row?.unavailable !== undefined) io.out(MESSAGES_NOT_RUNNING_HINT)
    } else if (row?.lastError === "auth_failed")
      io.out(
        name === APPLE_CONNECTOR
          ? APPLE_REFUSED_HINT
          : noCredential
            ? "macOS refused access. Allow it in System Settings, Privacy & Security, then run connect again."
            : "The credential was refused. Run connect again."
      )
    else if (name === APPLE_CONNECTOR && row?.unavailable !== undefined)
      io.out(APPLE_AGENT_HINT)
    return 1
  } catch (error) {
    const stem = noCredential
      ? "The gate"
      : "The credential is stored, but the gate"
    io.err(
      error instanceof GateRequestError
        ? `${stem} could not check ${name}: ${error.message}`
        : `${stem} did not answer the check of ${name}.`
    )
    // The gate builds the Apple probe only when the Eido Helper is pinned (main.ts), so a gate
    // without it answers 503 here. Say what is missing rather than leave "check its configuration".
    if (
      name === APPLE_CONNECTOR &&
      error instanceof GateRequestError &&
      error.status === 503
    )
      io.err(APPLE_HELPER_HINT)
    if (
      name === MESSAGES_CONNECTOR &&
      error instanceof GateRequestError &&
      error.status === 503
    )
      io.err(MESSAGES_NOT_SET_UP_HINT)
    return 1
  }
}

type Run = (file: string, args: readonly string[], done: () => void) => void

/**
 * Opens the URL in the Mac's default browser with `open`; elsewhere, or when it fails, the
 * printed URL is the way in. The URL carries the request's state and PKCE challenge, no secret.
 */
export function openInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  run: Run = (file, args, done) => {
    execFile(file, args, done)
  }
): void {
  if (platform === "darwin") run("open", [url], () => undefined)
}

if (import.meta.main) {
  process.exitCode = await connect(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    prompt: (question) => promptHidden(process.stdin, process.stderr, question),
    openBrowser: openInBrowser,
  })
}
