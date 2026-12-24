// The relay that connects Claude, asked on its loopback port. Its own state inside the VM is
// mac-mcp-relay's to report (relay-status.sh); here it answers or it does not.
import { fact, FEATURES, type SetupFeature } from "@eido/schemas"

import { setting, type Found, type HostProbe } from "./probe.ts"

/** The address the setup step gives the gate, tried before the step is done, so an installed relay is noticed. */
const features: readonly SetupFeature[] = FEATURES
const DECLARED = features
  .flatMap(({ steps }) => steps)
  .flatMap(({ action }) => (action.kind === "setting" ? action.settings : []))
  .find(({ key }) => key === "EIDO_ASSISTANT_RELAY_URL")?.value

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
        technical: `the relay does not answer on ${url}; in the mac-mcp-relay checkout, deploy/macos/relay-status.sh says why`,
      }
    : {
        fact: fact("claude.relay", "not-the-relay"),
        technical: `what answers on ${url} is not the relay (status ${status})`,
      }
}
