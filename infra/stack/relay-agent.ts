// The relay that connects Claude, as the Mac sees it. It is a program of its own (packages/relay):
// a VM kept up by its own LaunchAgent, `com.mac-mcp-relay.<name>.colima`. eido only reads that
// agent's plist and the relay's host.env, which holds ports and hashes and no secret, to find the
// one it talks to, and asks launchd to run it.
import { posix } from "node:path"
import { parseEnv } from "node:util"

import { parsePrint } from "../llama/launchd.ts"
import type { Exec } from "./ports.ts"
import { RepairRefused } from "./repairs.ts"

const PLIST = /^com\.mac-mcp-relay\.([a-z][a-z0-9-]{0,19})\.colima\.plist$/
/** The one path in the plist that says which checkout runs the relay. */
const WATCHDOG = /<string>(\/[^<]*)\/relay-watchdog\.sh<\/string>/

export type RelayAgentDeps = {
  uid: number | undefined
  home: string
  exec: Exec
  files: {
    read: (path: string) => string | undefined
    list: (dir: string) => string[]
  }
}

export type RelayAgent = {
  label: string
  plistPath: string
  /** The `deploy/macos` folder the agent runs the relay from. */
  scripts: string
  /** What the installer wrote of it: ports, and the hash of the bundle it runs. */
  settings: Record<string, string | undefined>
}

/** The LaunchAgent of the relay whose agent port is `url`'s, or undefined when this Mac has none. */
export function relayAgent(
  deps: Pick<RelayAgentDeps, "home" | "files">,
  url: string
): RelayAgent | undefined {
  const port = new URL(url).port
  const dir = posix.join(deps.home, "Library", "LaunchAgents")
  for (const file of deps.files.list(dir)) {
    const name = PLIST.exec(file)?.[1]
    if (name === undefined) continue
    const plistPath = posix.join(dir, file)
    const scripts = WATCHDOG.exec(deps.files.read(plistPath) ?? "")?.[1]
    if (scripts === undefined) continue
    const settings = parseEnv(
      deps.files.read(posix.join(scripts, "instances", name, "host.env")) ?? ""
    )
    if (settings["AGENT_PORT"] === port)
      return {
        label: file.replace(/\.plist$/, ""),
        plistPath,
        scripts,
        settings,
      }
  }
  return undefined
}

/**
 * Loads the relay's agent when it is not loaded, and has it look now when it is: it starts its VM
 * and restarts a relay that stopped answering.
 */
export async function startRelayAgent(
  deps: RelayAgentDeps,
  url: string | undefined
): Promise<boolean> {
  const { uid } = deps
  const agent = url === undefined ? undefined : relayAgent(deps, url)
  if (uid === undefined || agent === undefined)
    throw new RepairRefused(
      "unavailable",
      "no relay on this Mac answers for eido; see infra/assistant-relay/README.md"
    )
  const target = `gui/${uid}/${agent.label}`
  const printed = await deps.exec("launchctl", ["print", target])
  if (printed.code === 0 && parsePrint(printed.stdout).state === "running")
    return false
  const args =
    printed.code === 0
      ? ["kickstart", target]
      : ["bootstrap", `gui/${uid}`, agent.plistPath]
  const run = await deps.exec("launchctl", args)
  if (run.code !== 0)
    throw new Error(
      `launchctl ${args[0]}: ${run.stderr.trim() || `exit ${run.code}`}`
    )
  return true
}
