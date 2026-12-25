/**
 * The remote assistant connector's Mac-local settings (#1186, ADR 0018), read from
 * `EIDO_ASSISTANT_RELAY_URL` and `EIDO_ASSISTANT_SURFACES`. This is the one reader: the gate
 * dials the agent port it returns, and `infra/host/egress.ts` opens the same loopback port on the
 * gate user's pf allowlist from the same settings, so the two cannot disagree.
 *
 * The relay's agent port is published on loopback only, so any other address throws: the gate
 * refuses to start rather than dial a token off the host.
 */

export const ASSISTANT_RELAY_URL_ENV = "EIDO_ASSISTANT_RELAY_URL"
export const ASSISTANT_SURFACES_ENV = "EIDO_ASSISTANT_SURFACES"

/**
 * The groups of tools the connector can offer, narrowest first. `EIDO_ASSISTANT_SURFACES` is a
 * Mac-local ceiling: when set, only tools in the surfaces it names can be offered at all. Which
 * of those are on is the owner-signed assistant access table's choice (ADR 0019), where each
 * tool defaults by its sensitivity. Unset, every surface is within the ceiling.
 */
export const ASSISTANT_SURFACES = [
  "status",
  "things",
  "calendar_busy",
  "calendar",
  "reminders",
  "proposals",
  "replies",
  "answers",
  "email",
  "mail_summaries",
] as const
export type AssistantSurface = (typeof ASSISTANT_SURFACES)[number]
export const DEFAULT_ASSISTANT_SURFACES: readonly AssistantSurface[] =
  ASSISTANT_SURFACES

const LOOPBACK_HOSTS = ["127.0.0.1", "::1"] as const
export type AssistantLoopbackHost = (typeof LOOPBACK_HOSTS)[number]

export type AssistantSetting = {
  host: AssistantLoopbackHost
  port: number
  surfaces: readonly AssistantSurface[]
}

const BAD_URL = (value: string) =>
  new Error(
    `${ASSISTANT_RELAY_URL_ENV} must be http://127.0.0.1:<port> or http://[::1]:<port> (the relay's loopback agent port), not ${JSON.stringify(value)}`
  )

function relayAddress(value: string): Pick<AssistantSetting, "host" | "port"> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw BAD_URL(value)
  }
  const host = url.hostname === "[::1]" ? "::1" : url.hostname
  const loopback = LOOPBACK_HOSTS.find((candidate) => candidate === host)
  if (
    url.protocol !== "http:" ||
    loopback === undefined ||
    url.port === "" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw BAD_URL(value)
  return { host: loopback, port: Number(url.port) }
}

function surfaces(value: string): readonly AssistantSurface[] {
  if (value.trim() === "") return DEFAULT_ASSISTANT_SURFACES
  const named = value.split(",").map((name) => name.trim())
  const chosen: AssistantSurface[] = []
  for (const name of named) {
    const surface = ASSISTANT_SURFACES.find((candidate) => candidate === name)
    if (surface === undefined)
      throw new Error(
        `${ASSISTANT_SURFACES_ENV} names ${JSON.stringify(name)}; the surfaces are ${ASSISTANT_SURFACES.join(", ")}`
      )
    if (!chosen.includes(surface)) chosen.push(surface)
  }
  return ASSISTANT_SURFACES.filter((surface) => chosen.includes(surface))
}

/**
 * The connector's settings, or undefined when `EIDO_ASSISTANT_RELAY_URL` is unset (the
 * connector is off). Surfaces without a relay URL throw, so a half-set config is never silent.
 */
export function parseAssistantSetting(
  env: Readonly<Record<string, string | undefined>>
): AssistantSetting | undefined {
  const url = env[ASSISTANT_RELAY_URL_ENV] ?? ""
  const named = env[ASSISTANT_SURFACES_ENV] ?? ""
  if (url === "") {
    if (named !== "")
      throw new Error(
        `${ASSISTANT_SURFACES_ENV} needs ${ASSISTANT_RELAY_URL_ENV}`
      )
    return undefined
  }
  return { ...relayAddress(url), surfaces: surfaces(named) }
}
