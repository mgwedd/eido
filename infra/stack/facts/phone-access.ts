// How the phone reaches this Mac: Tailscale itself, then eido's own three `tailscale serve` routes
// (ADR 0004). Read only: other programs' routes are never touched, and Funnel is only looked at.
import { fact } from "@eido/schemas"

import { readServeProblems } from "../../tailscale/cli.ts"
import {
  parseDnsName,
  parseEdgeConfig,
  type Problem,
} from "../../tailscale/serve-routes.ts"
import type { StackConfig } from "../config.ts"
import { tailscaleBin } from "../process-control.ts"
import {
  day,
  isRecord,
  notFound,
  parseJson,
  reason,
  setting,
  TIMED_OUT,
  type Found,
  type HostProbe,
} from "./probe.ts"

const DAY_MS = 24 * 60 * 60_000
/** A key this close to its end is worth a visit to Tailscale before it cuts the phone off. */
export const KEY_WARNING_DAYS = 14

/** Days until `expiry`, counted down to a whole day; undefined for a key that does not expire. */
export function daysLeft(expiry: unknown, now: number): number | undefined {
  const at = typeof expiry === "string" ? Date.parse(expiry) : Number.NaN
  // Tailscale prints year 1 for a time that is not set.
  return Number.isFinite(at) && at > 0
    ? Math.floor((at - now) / DAY_MS)
    : undefined
}

/** Tailscale's state and, when it runs, this Mac's name on the tailnet. */
export async function tailscaleFact(
  probe: HostProbe
): Promise<{ found: Found; host?: string }> {
  const bin = tailscaleBin(probe.platform)
  const run = await probe.exec(bin, ["status", "--json"])
  // `status --json` prints its state and fails when nobody is signed in.
  const status = parseJson(run.stdout)
  const state = isRecord(status) ? status["BackendState"] : undefined
  const self =
    isRecord(status) && isRecord(status["Self"]) ? status["Self"] : {}
  const down = (code: "missing" | "stopped" | "signed-out") => ({
    found: {
      fact: fact("phone-access.tailscale", code),
      technical:
        typeof state === "string"
          ? `Tailscale is not connected (${state})`
          : `${bin} status failed: ${reason(run)}`,
      stopsStart: true as const,
    },
  })
  if (typeof state !== "string")
    return down(run.code !== TIMED_OUT && notFound(run) ? "missing" : "stopped")
  if (state === "NeedsLogin" || state === "NeedsMachineAuth")
    return down("signed-out")
  if (state !== "Running") return down("stopped")

  let host: string
  try {
    host = parseDnsName(run.stdout)
  } catch (error) {
    return {
      found: {
        fact: fact("phone-access.tailscale", "no-name"),
        technical: (error as Error).message,
        stopsStart: true,
      },
    }
  }
  const tailnet =
    isRecord(status) && isRecord(status["CurrentTailnet"])
      ? status["CurrentTailnet"]
      : {}
  const technical = `running, MagicDNS host ${host}`
  if (tailnet["MagicDNSEnabled"] === false)
    return {
      found: {
        fact: fact("phone-access.tailscale", "no-name"),
        technical: `${technical}; MagicDNS is off for the tailnet`,
      },
      host,
    }
  // An older Tailscale leaves the key out; null or an empty list says that no name has a certificate.
  const certs = isRecord(status) ? status["CertDomains"] : undefined
  if (certs === null || (Array.isArray(certs) && certs.length === 0))
    return {
      found: {
        fact: fact("phone-access.tailscale", "no-https"),
        technical: `${technical}; HTTPS certificates are off for the tailnet`,
      },
      host,
    }
  const days = daysLeft(self["KeyExpiry"], probe.now())
  return {
    found:
      days !== undefined && days <= KEY_WARNING_DAYS
        ? {
            fact: fact(
              "phone-access.tailscale",
              "key-expiring",
              day(Date.parse(String(self["KeyExpiry"])))
            ),
            technical: `${technical}; its key expires ${String(self["KeyExpiry"])}`,
          }
        : { fact: fact("phone-access.tailscale", "running"), technical },
    host,
  }
}

const has = (problems: readonly Problem[], kind: Problem["kind"]) =>
  problems.some((problem) => problem.kind === kind)

/**
 * Whether the three routes are in place. `started` says that eido was started here and not stopped:
 * before that, no routes are expected.
 */
export async function addressFact(
  probe: HostProbe,
  config: StackConfig,
  started: boolean
): Promise<Found[]> {
  const bin = tailscaleBin(probe.platform)
  let problems: readonly Problem[]
  try {
    problems = await readServeProblems(
      (args) => probe.exec(bin, args),
      parseEdgeConfig(config.serveFlags)
    )
  } catch (error) {
    return [
      {
        fact: fact("phone-access.address", "not-checked"),
        technical: (error as Error).message,
      },
    ]
  }
  const technical = problems.map((problem) => problem.message).join("; ")
  // Public beats everything: anyone on the internet could knock.
  if (has(problems, "funnel"))
    return [{ fact: fact("phone-access.address", "public"), technical }]
  if (problems.length === 0)
    return [
      {
        fact: fact("phone-access.address", "ok"),
        technical: `three routes on port ${config.edgePort}, Funnel off`,
      },
    ]
  if (!started) return []
  return [
    {
      fact: fact(
        "phone-access.address",
        has(problems, "foreign") ? "taken" : "missing"
      ),
      technical,
    },
  ]
}

/** The host name the checks use: the owner's setting, else what Tailscale says. */
export const hostOf = (
  probe: HostProbe,
  found: string | undefined
): string | undefined => setting(probe.env, "EIDO_TAILNET_HOST") ?? found
