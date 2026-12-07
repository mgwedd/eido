import {
  validateGateConnectorHealth,
  validateGateControlStatus,
  validateGateCredentialStatus,
  type GateConnectorHealth,
  type GateControlStatus,
  type GateCredentialStatus,
} from "@eido/schemas"

import { callGate, type GateOutcome } from "@/lib/admin/gate"
import { CONNECTOR_HEALTH_URL } from "@/lib/simplefin-sync"
import {
  DIAGNOSTICS_URL,
  parseDiagnostics,
  type Diagnostics,
} from "@/lib/dev-panel/diagnostics"
import { egressReasonIn, type EgressReason } from "@/lib/dev-panel/egress"
import { redactText } from "@/lib/dev-panel/redact"

/** How often the panel reads everything again while it is not paused. */
export const REFRESH_SECONDS = 10

/** The page's own route, read through the browser: answered, its code, or no answer. */
export type Reach =
  | { state: "up"; status: number; latencyMs: number }
  | { state: "down"; latencyMs: number }

/** One connector's health from core, with its last error redacted and any refusal code named. */
export type ConnectorRow = {
  name: string
  health: GateConnectorHealth["connectors"][number]["health"]
  consecutiveFailures: number
  unavailable: boolean
  lastError: string | null
  reason: EgressReason | null
  nextAttemptAt: string | null
}

export type CoreRead =
  | { kind: "ok"; latencyMs: number; connectors: ConnectorRow[] }
  | { kind: "down"; latencyMs: number }
  | { kind: "refused"; latencyMs: number; status: number }
  | { kind: "invalid"; latencyMs: number }

export type GateRead = {
  latencyMs: number
  credential: GateOutcome<GateCredentialStatus>
  control: GateOutcome<GateControlStatus>
}

/** Everything one refresh read. `server` is null when the panel's own route did not answer usably. */
export type PanelData = {
  readAt: string
  origin: string
  server: Diagnostics | null
  web: Reach
  gate: GateRead
  core: CoreRead
}

type Clock = () => number

async function timed<T>(
  now: Clock,
  run: () => Promise<T>
): Promise<{ value: T; latencyMs: number }> {
  const started = now()
  const value = await run()
  return { value, latencyMs: Math.round(now() - started) }
}

/** GET /healthz on this origin: whether the web server answers the browser, and how fast. */
export async function readWeb(
  fetchImpl: typeof fetch,
  now: Clock
): Promise<Reach> {
  const started = now()
  try {
    const response = await fetchImpl("/healthz", { cache: "no-store" })
    return {
      state: "up",
      status: response.status,
      latencyMs: Math.round(now() - started),
    }
  } catch {
    return { state: "down", latencyMs: Math.round(now() - started) }
  }
}

export function connectorRows(health: GateConnectorHealth): ConnectorRow[] {
  return health.connectors.map((row) => {
    const lastError =
      row.lastError === undefined ? null : redactText(row.lastError)
    return {
      name: row.name,
      health: row.health,
      consecutiveFailures: row.consecutiveFailures,
      unavailable: row.unavailable !== undefined,
      lastError,
      reason: lastError === null ? null : egressReasonIn(lastError),
      nextAttemptAt: row.nextAttemptAt ?? null,
    }
  })
}

/** Core's connector health through the browser's path to core. Messages are never read. */
export async function readCore(
  fetchImpl: typeof fetch,
  now: Clock
): Promise<CoreRead> {
  const started = now()
  const elapsed = () => Math.round(now() - started)
  let response: Response
  try {
    response = await fetchImpl(CONNECTOR_HEALTH_URL, { cache: "no-store" })
  } catch {
    return { kind: "down", latencyMs: elapsed() }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return { kind: "refused", latencyMs: elapsed(), status: response.status }
  }
  let json: unknown
  try {
    json = await response.json()
  } catch {
    return { kind: "invalid", latencyMs: elapsed() }
  }
  const parsed = validateGateConnectorHealth(json)
  return parsed.ok
    ? {
        kind: "ok",
        latencyMs: elapsed(),
        connectors: connectorRows(parsed.value),
      }
    : { kind: "invalid", latencyMs: elapsed() }
}

/** The gate's passkey status (public) and control-state status (session) through /api/gate. */
export async function readGate(now: Clock): Promise<GateRead> {
  const { value: credential, latencyMs } = await timed(now, () =>
    callGate("/passkey/status", validateGateCredentialStatus)
  )
  const control = await callGate("/audit/control", validateGateControlStatus)
  return { latencyMs, credential, control }
}

/** The panel's own route: the server-side diagnostics, or null when it did not answer usably. */
export async function readServer(
  fetchImpl: typeof fetch
): Promise<Diagnostics | null> {
  try {
    const response = await fetchImpl(DIAGNOSTICS_URL, { cache: "no-store" })
    if (!response.ok) return null
    return parseDiagnostics(await response.json())
  } catch {
    return null
  }
}

export type PanelDeps = {
  fetch: typeof fetch
  now: Clock
  date: () => Date
  origin: string
}

/** One refresh: every read at once. */
export async function loadPanel(deps: PanelDeps): Promise<PanelData> {
  const [server, web, gate, core] = await Promise.all([
    readServer(deps.fetch),
    readWeb(deps.fetch, deps.now),
    readGate(deps.now),
    readCore(deps.fetch, deps.now),
  ])
  return {
    readAt: deps.date().toISOString(),
    origin: deps.origin,
    server,
    web,
    gate,
    core,
  }
}

/** Whether the browser reached the gate at all (any answer counts). */
export function gateAnswered(gate: GateRead): boolean {
  return gate.credential.kind !== "unreachable"
}

/** Whether the browser reached core at all (any answer counts). */
export function coreAnswered(core: CoreRead): boolean {
  return core.kind !== "down"
}

/**
 * How the browser's path to a service compares with the web server's loopback probe: both
 * answer, the route through this origin is broken while the service runs, or the service
 * itself does not answer. Unknown when the loopback probe is missing.
 */
export type ServePath = "ok" | "route broken" | "service down" | "unknown"

export function servePath(
  browser: boolean,
  loopback: boolean | null
): ServePath {
  if (browser) return "ok"
  if (loopback === null) return "unknown"
  return loopback ? "route broken" : "service down"
}

export function loopbackUp(
  server: Diagnostics | null,
  service: "gate" | "core"
): boolean | null {
  const probe = server?.probes.find((p) => p.service === service)
  return probe === undefined ? null : probe.state === "up"
}

/** The services the browser could not reach, in a fixed order. */
export function downServices(data: PanelData): string[] {
  const down: string[] = []
  if (data.web.state === "down") down.push("web")
  if (!gateAnswered(data.gate)) down.push("gate")
  if (!coreAnswered(data.core)) down.push("core")
  return down
}

/** The one line the panel announces for the services' state. */
export function healthSummary(data: PanelData): {
  role: "status" | "alert"
  message: string
} {
  const down = downServices(data)
  return down.length === 0
    ? { role: "status", message: "Web, gate and core are answering." }
    : { role: "alert", message: `Not answering: ${down.join(", ")}.` }
}

/** Plain words for a gate outcome that was not a value. */
export function outcomeText(outcome: GateOutcome<unknown>): string {
  switch (outcome.kind) {
    case "ok":
      return "ok"
    case "unreachable":
      return "no answer"
    case "expired":
      return "no session (401)"
    case "step-up":
      return "needs step-up (403)"
    case "refused":
      return `refused ${outcome.status} ${outcome.code}`
    case "invalid":
      return "answer did not match its schema"
  }
}

/** Passkey enrolment and session, in plain words. */
export function passkeyText(
  outcome: GateOutcome<GateCredentialStatus>
): string {
  if (outcome.kind !== "ok") return outcomeText(outcome)
  const { enrolled, revoked, sessionExpiresAt, recovery } = outcome.value
  const enrolment = enrolled ? "enrolled" : revoked ? "revoked" : "not enrolled"
  const session =
    sessionExpiresAt === null
      ? "no session"
      : `session until ${sessionExpiresAt}`
  return `${enrolment}, ${session}${recovery ? ", recovery pending" : ""}`
}

/** The gate's control-state checkpoint, in plain words. */
export function controlText(outcome: GateOutcome<GateControlStatus>): string {
  if (outcome.kind !== "ok") return outcomeText(outcome)
  const status = outcome.value
  if (!status.enforced) return "not enforced"
  return status.denied === null ? "verified" : `denied: ${status.denied}`
}
