// Everything this Mac knows about eido with none of eido's processes asked (ADR 0029): one fact for
// each check that is the Mac's. The terminal doctor, the start and the supervisor's GET /setup all
// come through here, so they cannot disagree.
import { buildStackConfig, planeOf, type StackConfig } from "../config.ts"
import { backupFacts } from "./backup.ts"
import { relayBuildFact, relayFact } from "./claude.ts"
import {
  appleHelperFact,
  fileHelperFact,
  messagesReaderFact,
} from "./helpers.ts"
import {
  diskFact,
  fileVaultFact,
  loginAgentFact,
  nodeFact,
  partsFact,
  planeDown,
  portsFact,
  processesFact,
  runningProcesses,
  settingsFact,
  volumeFact,
} from "./mac.ts"
import { modelFacts } from "./model.ts"
import { addressFact, hostOf, tailscaleFact } from "./phone-access.ts"
import type { Found, HostOptions, HostProbe } from "./probe.ts"
import { bridgeFact, calendarAddressFact, protonAccountFact } from "./proton.ts"
import { shortcutFact } from "./shortcut.ts"
import { updateFacts } from "./updates.ts"
import { keychainFact, testVaultFact } from "./vault.ts"
import { webSignInFact } from "./web-sign-in.ts"

/** The stack's config as prod would start it, or why the settings do not make one. */
function configOf(
  probe: HostProbe,
  host: string | undefined
): { config: StackConfig } | { problem: Error } {
  try {
    return {
      config: buildStackConfig({
        mode: "prod",
        platform: probe.platform,
        plane: planeOf(probe.env),
        env: probe.env,
        home: probe.home,
        repoRoot: probe.repoRoot,
        nodePath: "node",
        tailnetHost: host ?? "localhost",
      }),
    }
  } catch (error) {
    return { problem: error as Error }
  }
}

export type HostFacts = {
  found: Found[]
  /** The checks that failed to run, each with why; one of them never hides the others. */
  unchecked: string[]
}

type Checked = Found | readonly Found[]

/**
 * Runs the checks, side by side where they do not depend on each other. `unreadable` is why
 * stack.env cannot be used, when it cannot: the probe's environment then has what is whole of it.
 * Before a start a check that cannot run stops the start, by throwing.
 */
export async function hostFacts(
  probe: HostProbe,
  options: HostOptions,
  unreadable?: Error
): Promise<HostFacts> {
  const unchecked: string[] = []
  const all = async (
    checks: Readonly<Record<string, () => Checked | Promise<Checked>>>
  ): Promise<Found[]> =>
    (
      await Promise.all(
        Object.entries(checks).map(async ([name, check]) => {
          try {
            return await check()
          } catch (error) {
            if (options.kind === "start") throw error
            unchecked.push(
              `${name}: ${error instanceof Error ? error.message : String(error)}`
            )
            return []
          }
        })
      )
    ).flat()

  const tailscale = options.serve ? await tailscaleFact(probe) : undefined
  const host = hostOf(probe, tailscale?.host)
  const made = configOf(probe, host)
  const config = "config" in made ? made.config : undefined
  const processes =
    config === undefined ? undefined : await runningProcesses(probe, config)
  // A stop on purpose leaves no pid file, a crash does.
  const started =
    processes !== undefined &&
    processes.running.length + processes.crashed.length > 0
  const origin =
    options.serve && host !== undefined && config !== undefined
      ? new URL(config.url).origin
      : undefined

  const needed = await all({
    node: () => nodeFact(probe),
    parts: () => partsFact(probe),
    settings: () =>
      settingsFact(
        probe,
        {
          ...(unreadable === undefined ? {} : { unreadable }),
          ...("problem" in made ? { misfit: made.problem } : {}),
        },
        config
      ),
    tailscale: () => tailscale?.found ?? [],
    "web sign-in": () => webSignInFact(probe, origin),
    // Split: the vault and its keychain belong to the plane's gate user, not to this account.
    keychain: () =>
      config?.plane === "split"
        ? []
        : probe.platform === "darwin"
          ? keychainFact(probe, { ...options, running: started })
          : testVaultFact(probe),
    volume: () => (config === undefined ? [] : volumeFact(probe, config)),
    model: () => modelFacts(probe, options),
    ports: () => (config === undefined ? [] : portsFact(probe, config)),
  })
  if (options.kind === "start") return { found: needed, unchecked }

  const rest = await all({
    "login agent and processes": async () => {
      const agent = await loginAgentFact(probe)
      if (config === undefined) return agent
      // The agent starts a part that crashed again, but not without its settings.
      const watched = agent.fact.code === "on" && unreadable === undefined
      const own = await processesFact(probe, config, watched)
      const down =
        config.plane === "split" ? await planeDown(probe, config) : undefined
      return [agent, down ?? own]
    },
    disk: () => (config === undefined ? [] : diskFact(probe, config)),
    filevault: () => fileVaultFact(probe),
    address: () =>
      config === undefined || tailscale?.host === undefined
        ? []
        : addressFact(probe, config, started),
    // Without its settings eido can neither look for an update nor install one.
    updates: () =>
      config === undefined || unreadable !== undefined
        ? []
        : updateFacts(probe, config),
    bridge: () => bridgeFact(probe),
    "proton account": () => protonAccountFact(probe),
    "calendar address": () => calendarAddressFact(probe),
    "calendar helper": () => appleHelperFact(probe),
    "messages reader": () => messagesReaderFact(probe),
    "folder helper": () => fileHelperFact(probe),
    relay: () => relayFact(probe),
    "relay build": () => relayBuildFact(probe),
    backup: () => backupFacts(probe),
    "short address": () => shortcutFact(probe, config),
  })
  return { found: [...needed, ...rest], unchecked }
}
