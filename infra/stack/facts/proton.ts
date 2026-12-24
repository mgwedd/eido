// Proton Mail Bridge on this Mac, and whether eido was told which account to read through it. No
// password is involved: Bridge's greeting comes before any sign-in.
import { fact } from "@eido/schemas"

import { isGreeting } from "../../bridge/health.ts"
import { parsePrint, printArgs } from "../../bridge/launchctl.ts"
import { DEFAULT_BRIDGE_PATH, layout } from "../../bridge/plist.ts"
import { list, setting, type Found, type HostProbe } from "./probe.ts"

/** Bridge's own defaults, tried until the owner has said which ports it chose. */
const DEFAULT_IMAP_PORT = 1143
const GREETING_LIMIT_MS = 2_000
const APP = "/Proton Mail Bridge.app/Contents/MacOS/"

/** The login item Bridge's own "start at login" writes; a second Bridge then fights over the ports. */
const ownLoginItem = (home: string): string =>
  `${home}/Library/LaunchAgents/Proton Mail Bridge.plist`

/** Bridge keeps this from the first time it was opened. */
const bridgeVault = (home: string): string =>
  `${home}/Library/Application Support/protonmail/bridge-v3/vault.enc`

/**
 * How many Bridges run, from `ps -axo pid=,ppid=,args=`: a launcher starts further processes of the
 * same app, so only those whose parent is not Bridge count.
 */
export function bridgeCopies(ps: string): number {
  const rows = ps.split("\n").flatMap((line) => {
    const [, pid, parent, args = ""] =
      /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []
    return args.includes(APP) ? [{ pid, parent }] : []
  })
  const pids = new Set(rows.map((row) => row.pid))
  return rows.filter((row) => !pids.has(row.parent)).length
}

export async function bridgeFact(probe: HostProbe): Promise<Found[]> {
  const { uid } = probe
  if (probe.platform !== "darwin" || uid === undefined) return []
  const found = (
    code: Parameters<typeof fact<"proton-mail.bridge">>[1],
    technical: string
  ): Found[] => [{ fact: fact("proton-mail.bridge", code), technical }]
  const { plistPath } = layout(probe.home)
  const ours = probe.files.exists(plistPath)
  if (!ours) {
    if (!probe.files.exists(DEFAULT_BRIDGE_PATH))
      return found("missing", `no Bridge at ${DEFAULT_BRIDGE_PATH}`)
    // Someone may use Bridge without eido, so this is a step to do and not a problem.
    return probe.files.exists(bridgeVault(probe.home))
      ? found("opened", `Bridge was opened before; no ${plistPath}`)
      : found("installed", "Bridge was never opened")
  }
  const [ps, printed] = await Promise.all([
    probe.exec("ps", ["-axo", "pid=,ppid=,args="]),
    probe.exec("launchctl", printArgs(uid)),
  ])
  const copies = bridgeCopies(ps.stdout)
  const second = ownLoginItem(probe.home)
  if (copies > 1 || probe.files.exists(second))
    return found(
      "two-copies",
      copies > 1 ? `${copies} Bridges run` : `${second} starts a second one`
    )
  if (printed.code !== 0 || parsePrint(printed.stdout).state !== "running")
    return found(
      "stopped",
      `com.eido.proton-bridge does not run; see ${layout(probe.home).errLog}`
    )
  // Bridge opens its mail ports only once somebody is signed in.
  const port = Number(
    setting(probe.env, "EIDO_BRIDGE_IMAP_PORT") ?? DEFAULT_IMAP_PORT
  )
  try {
    const first = await probe.greeting("127.0.0.1", port, GREETING_LIMIT_MS)
    return isGreeting("imap", first)
      ? found("running", `IMAP greets on port ${port}`)
      : found("not-signed-in", `port ${port} is not Bridge's IMAP`)
  } catch (error) {
    return found(
      "not-signed-in",
      `Bridge runs and port ${port} does not answer: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/** The gate reads these four together, and core reads mail only once it knows the address. */
export function protonAccountFact(probe: HostProbe): Found {
  const username = setting(probe.env, "EIDO_BRIDGE_USERNAME")
  const address = setting(probe.env, "EIDO_PROTON_USERNAME")
  if (username === undefined && address === undefined)
    return { fact: fact("proton-mail.account", "off") }
  const certificate = setting(probe.env, "EIDO_BRIDGE_CERT_PATH")
  const untrusted = [
    ...(username === undefined ? ["EIDO_BRIDGE_USERNAME is not set"] : []),
    ...(setting(probe.env, "EIDO_BRIDGE_HOST") === undefined
      ? ["EIDO_BRIDGE_HOST is not set"]
      : []),
    ...(certificate === undefined ||
    setting(probe.env, "EIDO_BRIDGE_CERT_SHA256") === undefined
      ? ["Bridge's certificate is not pinned"]
      : probe.files.exists(certificate)
        ? []
        : [`no certificate at ${certificate}`]),
  ]
  if (username !== undefined && address === undefined)
    return {
      fact: fact("proton-mail.account", "not-read"),
      technical:
        "EIDO_PROTON_USERNAME is not set, so core registers no Proton connector",
    }
  return untrusted.length > 0
    ? {
        fact: fact("proton-mail.account", "not-trusted"),
        technical: list(untrusted),
      }
    : { fact: fact("proton-mail.account", "set") }
}

/** Where the gate sends invitations: without an address it writes nothing to Proton Calendar. */
export const calendarAddressFact = (probe: HostProbe): Found => ({
  fact: fact(
    "proton-calendar.address",
    ["EIDO_PROTON_CALENDAR_OWNER_ADDRESS", "EIDO_OWNER_ADDRESS"].some(
      (key) => (probe.env[key] ?? "").trim() !== ""
    )
      ? "set"
      : "off"
  ),
})
