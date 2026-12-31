// `pnpm stack:shortcut install|status|remove`: `https://eido.<tailnet>.ts.net` with no port (ADR 0004).
//
// A second Tailscale node named `eido` runs on the Mac under a LaunchAgent and redirects ports 80
// and 443 to Eido's real origin. It serves none of Eido's data, so the origin, the passkeys and the
// serve routes stay as they are.
//
// The node is Homebrew's open-source tailscaled in userspace mode, which needs no root. In that mode
// tailscaled forwards a connection to any port it does not serve to 127.0.0.1, which would open every
// loopback service on the Mac to the tailnet. It therefore runs under a sandbox profile that denies
// connections to localhost, and install proves that once the node answers, or stops it for good.
import { createServer, connect } from "node:net"
import type { AddressInfo } from "node:net"

import { escapeXml } from "../llama/launchd.ts"
import { DEFAULT_EIDO_PORT, parseDnsName } from "./serve-routes.ts"

export const SHORTCUT_NAME = "eido"
export const SHORTCUT_LABEL = "com.eido.shortcut"

/** Where Homebrew puts the formula on Apple silicon and Intel, linked or not. */
const BREW_PREFIXES = ["/opt/homebrew", "/usr/local"] as const

export const SANDBOX_PROFILE =
  '(version 1)(allow default)(deny network-outbound (remote ip "localhost:*"))'

export type RunResult = { code: number; stdout: string; stderr: string }

export type Deps = {
  platform: NodeJS.Platform
  uid: number
  home: string
  run: (
    bin: string,
    args: readonly string[],
    input?: string
  ) => Promise<RunResult>
  /** Runs with the terminal attached, for the sign-in link. Returns the exit code. */
  runAttached: (bin: string, args: readonly string[]) => Promise<number>
  exists: (path: string) => boolean
  /** The path with symbolic links resolved, or undefined when it does not exist. */
  realPath: (path: string) => string | undefined
  /** Creates the directory (and its parents), private to the owner. */
  makePrivateDir: (path: string) => void
  writeFile: (path: string, text: string) => void
  remove: (path: string) => void
  /** The status and Location of one request, without following the redirect. */
  head: (
    url: string
  ) => Promise<{ status: number; location: string | undefined }>
  reachesLoopback: (host: string) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  out: (line: string) => void
  err: (line: string) => void
}

class ShortcutError extends Error {}

export type Layout = {
  stateDir: string
  socket: string
  plist: string
  log: string
}

export function shortcutLayout(home: string): Layout {
  const stateDir = `${home}/Library/Application Support/eido-shortcut`
  return {
    stateDir,
    socket: `${stateDir}/tailscaled.sock`,
    plist: `${home}/Library/LaunchAgents/${SHORTCUT_LABEL}.plist`,
    log: `${stateDir}/tailscaled.log`,
  }
}

/** The LaunchAgent: tailscaled in userspace mode, inside the sandbox profile. */
export function shortcutPlist(tailscaled: string, layout: Layout): string {
  const args = [
    "/usr/bin/sandbox-exec",
    "-p",
    SANDBOX_PROFILE,
    tailscaled,
    "--tun=userspace-networking",
    "--port=0",
    `--statedir=${layout.stateDir}`,
    `--socket=${layout.socket}`,
  ]
  const lines = args
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SHORTCUT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${lines}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(layout.log)}</string>
</dict>
</plist>
`
}

/** Serve config for the node: a temporary redirect on 80 and 443, and nothing else. */
export function redirectConfig(name: string, origin: string) {
  const web = { Handlers: { "/": { Redirect: `${origin}\${REQUEST_URI}` } } }
  return {
    TCP: { "80": { HTTP: true }, "443": { HTTPS: true } },
    Web: { [`${name}:80`]: web, [`${name}:443`]: web },
  }
}

type NodeStatus = { state: string; keyExpiry: string | undefined }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

export function parseNodeStatus(text: string): NodeStatus | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value["BackendState"] !== "string")
    return undefined
  const self = isRecord(value["Self"]) ? value["Self"] : {}
  const expiry = self["KeyExpiry"]
  return {
    state: value["BackendState"],
    keyExpiry: typeof expiry === "string" ? expiry : undefined,
  }
}

/** Homebrew's `tailscale`, by its opt path, or undefined when it is not installed. */
export const installedCli = (
  exists: (path: string) => boolean
): string | undefined =>
  BREW_PREFIXES.map((prefix) => `${prefix}/opt/tailscale/bin/tailscale`).find(
    exists
  )

/** Homebrew's binaries by their opt path, which works while the formula is unlinked. */
function brewBinaries(deps: Deps): { cli: string; daemon: string } {
  for (const prefix of BREW_PREFIXES) {
    const bin = `${prefix}/opt/tailscale/bin`
    if (!deps.exists(`${bin}/tailscaled`)) continue
    // A linked formula puts its own `tailscale` on PATH. The stack and the relay need the app's.
    if (deps.realPath(`${prefix}/bin/tailscale`)?.includes("/Cellar/") === true)
      throw new ShortcutError(
        "Homebrew's tailscale command would hide the Tailscale app's, which eido uses. Run: brew unlink tailscale"
      )
    return { cli: `${bin}/tailscale`, daemon: `${bin}/tailscaled` }
  }
  throw new ShortcutError(
    "Homebrew's Tailscale is not installed. Run: brew install tailscale && brew unlink tailscale"
  )
}

async function must(
  deps: Deps,
  what: string,
  bin: string,
  args: readonly string[],
  input?: string
): Promise<string> {
  const run = await deps.run(bin, args, input)
  if (run.code !== 0)
    throw new ShortcutError(
      `${what} failed: ${run.stderr.trim() || `exit ${run.code}`}`
    )
  return run.stdout
}

const jobTarget = (deps: Deps) => `gui/${deps.uid}/${SHORTCUT_LABEL}`

async function unload(deps: Deps): Promise<void> {
  const loaded = async () =>
    (await deps.run("/bin/launchctl", ["print", jobTarget(deps)])).code === 0
  if (!(await loaded())) return
  await deps.run("/bin/launchctl", ["bootout", jobTarget(deps)])
  for (let i = 0; i < 40; i++) {
    if (!(await loaded())) return
    await deps.sleep(250)
  }
  throw new ShortcutError(`${SHORTCUT_LABEL} did not stop`)
}

async function nodeStatus(
  deps: Deps,
  cli: string,
  layout: Layout
): Promise<{ text: string; status: NodeStatus } | undefined> {
  const run = await deps.run(cli, [
    `--socket=${layout.socket}`,
    "status",
    "--json",
  ])
  const status = parseNodeStatus(run.stdout)
  return status === undefined ? undefined : { text: run.stdout, status }
}

async function waitForDaemon(
  deps: Deps,
  cli: string,
  layout: Layout
): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const seen = await nodeStatus(deps, cli, layout)
    if (seen !== undefined && seen.status.state !== "NoState") return
    await deps.sleep(250)
  }
  throw new ShortcutError(`tailscaled did not start; see ${layout.log}`)
}

/** What stops the redirect on one URL from being right, or undefined when it is right. */
async function redirectProblem(
  deps: Deps,
  scheme: "http" | "https",
  name: string,
  origin: string
): Promise<string | undefined> {
  const url = `${scheme}://${name}/queue?from=shortcut`
  try {
    const { status, location } = await deps.head(url)
    if (status === 302 && location === `${origin}/queue?from=shortcut`)
      return undefined
    return `${url} answered ${status} ${location ?? "without a Location"}`
  } catch (error) {
    return `${url}: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function install(deps: Deps): Promise<number> {
  const { cli, daemon } = brewBinaries(deps)
  const layout = shortcutLayout(deps.home)
  const mac = parseDnsName(
    await must(deps, "tailscale status", "tailscale", ["status", "--json"])
  )
  const origin = `https://${mac}:${DEFAULT_EIDO_PORT}`
  const name = `${SHORTCUT_NAME}${mac.slice(mac.indexOf("."))}`

  await unload(deps)
  deps.makePrivateDir(layout.stateDir)
  deps.writeFile(layout.plist, shortcutPlist(daemon, layout))
  await must(deps, "launchctl bootstrap", "/bin/launchctl", [
    "bootstrap",
    `gui/${deps.uid}`,
    layout.plist,
  ])
  await waitForDaemon(deps, cli, layout)

  deps.out(
    `Adding "${SHORTCUT_NAME}" to your tailnet. Open the link if one is shown.`
  )
  const up = await deps.runAttached(cli, [
    `--socket=${layout.socket}`,
    "up",
    `--hostname=${SHORTCUT_NAME}`,
    "--accept-dns=false",
    "--accept-routes=false",
  ])
  if (up !== 0) throw new ShortcutError("the sign-in did not finish")

  const seen = await nodeStatus(deps, cli, layout)
  const got = seen === undefined ? "nothing" : parseDnsName(seen.text)
  if (got !== name) {
    await unload(deps)
    throw new ShortcutError(
      `the new device is ${got}, not ${name}, so the name is taken or belongs to another tailnet. Remove the old "${SHORTCUT_NAME}" device at https://login.tailscale.com/admin/machines, run "pnpm stack:shortcut remove", then install again. The node is stopped.`
    )
  }

  await must(
    deps,
    "tailscale serve",
    cli,
    [`--socket=${layout.socket}`, "serve", "set-raw"],
    JSON.stringify(redirectConfig(name, origin))
  )
  deps.out("Waiting for the certificate; the first time can take a minute.")
  let problem: string | undefined
  for (let i = 0; i < 30; i++) {
    problem =
      (await redirectProblem(deps, "http", name, origin)) ??
      (await redirectProblem(deps, "https", name, origin))
    if (problem === undefined) break
    await deps.sleep(3000)
  }
  if (problem !== undefined)
    throw new ShortcutError(`the redirect does not work yet: ${problem}`)

  // Only now: the redirect answered, so a connection that does not arrive was refused by the node
  // and not lost to a name or a network that is not up yet.
  if (await deps.reachesLoopback(name)) {
    await unload(deps)
    deps.remove(layout.plist)
    throw new ShortcutError(
      "a service on this Mac's loopback address could be reached through the new device. It is stopped and will not start again."
    )
  }

  deps.out(`ok: https://${name} opens ${origin}`)
  deps.out(
    `ok: this Mac's loopback services cannot be reached through ${SHORTCUT_NAME}`
  )
  reportExpiry(deps, seen?.status.keyExpiry)
  return 0
}

function reportExpiry(deps: Deps, keyExpiry: string | undefined): void {
  if (keyExpiry === undefined) deps.out("ok: the device's key does not expire")
  else
    deps.out(
      `The shortcut stops on ${keyExpiry.slice(0, 10)}, when its key expires. To keep it, choose "Disable key expiry" for "${SHORTCUT_NAME}" at https://login.tailscale.com/admin/machines`
    )
}

async function status(deps: Deps): Promise<number> {
  const { cli } = brewBinaries(deps)
  const layout = shortcutLayout(deps.home)
  const seen = await nodeStatus(deps, cli, layout)
  if (seen === undefined || seen.status.state !== "Running")
    throw new ShortcutError(
      `the shortcut is not running (${seen?.status.state ?? "no node"}). Run: pnpm stack:shortcut install`
    )
  const name = parseDnsName(seen.text)
  const mac = parseDnsName(
    await must(deps, "tailscale status", "tailscale", ["status", "--json"])
  )
  const origin = `https://${mac}:${DEFAULT_EIDO_PORT}`
  const problem =
    (await redirectProblem(deps, "http", name, origin)) ??
    (await redirectProblem(deps, "https", name, origin))
  if (problem !== undefined) throw new ShortcutError(problem)
  deps.out(`ok: https://${name} opens ${origin}`)
  reportExpiry(deps, seen.status.keyExpiry)
  return 0
}

async function remove(deps: Deps): Promise<number> {
  const layout = shortcutLayout(deps.home)
  await unload(deps)
  deps.remove(layout.plist)
  deps.remove(layout.stateDir)
  deps.out(
    `Removed from this Mac. Delete the "${SHORTCUT_NAME}" device at https://login.tailscale.com/admin/machines`
  )
  return 0
}

/**
 * Whether a connection to a port on `host` arrives at a listener bound to 127.0.0.1 on this Mac.
 * The listener itself decides: a proxy may accept a connection and only then fail to forward it.
 */
export async function reachesLoopback(
  host: string,
  timeoutMs = 5000
): Promise<boolean> {
  const server = createServer()
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  )
  const { port } = server.address() as AddressInfo // a TCP listener's address is always AddressInfo
  const socket = connect({ host, port })
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      const settle = (reached: boolean) => {
        clearTimeout(timer)
        resolve(reached)
      }
      server.once("connection", (peer) => {
        peer.destroy()
        settle(true)
      })
      socket.once("error", () => settle(false))
    })
  } finally {
    socket.destroy()
    server.close()
  }
}

const COMMANDS: Readonly<Record<string, (deps: Deps) => Promise<number>>> = {
  install,
  status,
  remove,
}

export async function main(
  argv: readonly string[],
  deps: Deps
): Promise<number> {
  const command = argv.length === 1 ? COMMANDS[argv[0] ?? ""] : undefined
  if (command === undefined) {
    deps.err("usage: pnpm stack:shortcut install|status|remove")
    return 2
  }
  if (deps.platform !== "darwin") {
    deps.err("FAIL: the shortcut runs on macOS only")
    return 1
  }
  try {
    return await command(deps)
  } catch (error) {
    deps.err(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
