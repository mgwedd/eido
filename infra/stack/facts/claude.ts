// The relay that connects Claude, asked on its loopback port. Its own state inside the VM is
// the relay's own to report (relay-status.sh); here it answers or it does not, and it was built
// from the bundle this eido ships or it was not.
import { posix } from "node:path"

import { fact, FEATURES, settingFields } from "@eido/schemas"

import { relayAgent } from "../relay-agent.ts"
import { setting, type Found, type HostProbe } from "./probe.ts"

/** The address the setup step gives the gate, tried before the step is done, so an installed relay is noticed. */
const DECLARED = settingFields(FEATURES).find(
  ({ key }) => key === "EIDO_ASSISTANT_RELAY_URL"
)?.value

export async function relayFact(probe: HostProbe): Promise<Found> {
  const configured = setting(probe.env, "EIDO_ASSISTANT_RELAY_URL")
  const url = configured ?? DECLARED
  if (url === undefined) return { fact: fact("claude.relay", "off") }
  let status: number | undefined
  try {
    // Asked without a token: a relay that is up refuses it with 401.
    status = (await probe.fetch(new URL("/agent/poll", url).href)).status
  } catch {
    status = undefined
  }
  if (status === 401)
    return {
      fact: fact("claude.relay", "answering"),
      technical: `the relay answers on ${url}`,
    }
  if (configured === undefined) return { fact: fact("claude.relay", "off") }
  return status === undefined
    ? {
        fact: fact("claude.relay", "not-answering"),
        technical: `the relay does not answer on ${url}; packages/relay/deploy/macos/relay-status.sh says why`,
      }
    : {
        fact: fact("claude.relay", "not-the-relay"),
        technical: `what answers on ${url} is not the relay (status ${status})`,
      }
}

/** The file every version of eido builds for the relay's container (packages/relay/build.ts). */
const SHIPPED = "packages/relay/dist/mcp-relay.mjs"

/**
 * Compares the bundle the installed relay runs (BUNDLE in its host.env) with the one this version
 * built. A difference is a notice: the relay works, and only its own command changes it. With no
 * relay here, none that says its bundle, or no build, there is nothing to compare.
 */
export async function relayBuildFact(probe: HostProbe): Promise<Found> {
  const url = setting(probe.env, "EIDO_ASSISTANT_RELAY_URL") ?? DECLARED
  const agent = url === undefined ? undefined : relayAgent(probe, url)
  const installed = agent?.settings["BUNDLE"]
  const shipped = posix.join(probe.repoRoot, SHIPPED)
  if (
    agent === undefined ||
    installed === undefined ||
    !probe.files.exists(shipped)
  )
    return { fact: fact("claude.relay-build", "off") }
  const ours = await probe.sha256(shipped)
  return ours === installed
    ? { fact: fact("claude.relay-build", "current") }
    : {
        fact: fact("claude.relay-build", "different"),
        technical: `the relay run from ${agent.scripts} holds bundle ${installed.slice(0, 7)}, this eido ships ${ours.slice(0, 7)}`,
      }
}
