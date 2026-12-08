// Synthetic fixtures for the dev troubleshooting panel. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { Diagnostics } from "@/lib/dev-panel/diagnostics"
import type { LogRow } from "@/lib/dev-panel/logs"
import type { GateRead, PanelData } from "@/lib/dev-panel/panel"

export const gateUp: GateRead = {
  latencyMs: 4,
  credential: {
    kind: "ok",
    status: 200,
    value: {
      enrolled: true,
      revoked: false,
      sessionExpiresAt: "2026-12-01T12:00:00.000Z",
    },
  },
  control: { kind: "ok", status: 200, value: { enforced: true, denied: null } },
}

export const gateDown: GateRead = {
  latencyMs: 2,
  credential: { kind: "unreachable" },
  control: { kind: "unreachable" },
}

/** A trace id shared by the gate and core rows of one request. */
export const TRACE = "a1b2c3d4e5f60718"

export const gateLog: LogRow[] = [
  {
    service: "gate",
    at: "2026-12-01T10:00:03.000Z",
    level: "warn",
    component: "gate",
    event: "egress.refused",
    trace: TRACE,
    fields: {
      route: "/egress/simplefin",
      status: 403,
      reason: "connector_unknown",
    },
    text: "route=/egress/simplefin status=403 reason=connector_unknown",
    reason: "connector_unknown",
  },
  {
    service: "gate",
    at: "2026-12-01T10:00:01.000Z",
    level: "info",
    component: "gate",
    event: "listening",
    trace: null,
    fields: { listener: "phone" },
    text: "listener=phone",
    reason: null,
  },
]

export const coreLog: LogRow[] = [
  {
    service: "core",
    at: "2026-12-01T10:00:02.500Z",
    level: "info",
    component: "core",
    event: "request.start",
    trace: TRACE,
    fields: { route: "/sync/simplefin" },
    text: "route=/sync/simplefin",
    reason: null,
  },
]

export const webLog: LogRow[] = [
  {
    service: "web",
    at: null,
    level: "error",
    component: "web",
    event: "output",
    trace: null,
    fields: { msg: "Error: listen EADDRINUSE" },
    text: "Error: listen EADDRINUSE",
    reason: null,
  },
]

export function server(rows: {
  gate: LogRow[]
  core: LogRow[]
  web: LogRow[]
  supervisor?: LogRow[]
}): Diagnostics {
  return {
    generatedAt: "2026-12-01T10:00:05.000Z",
    mode: "development",
    dirs: { stack: "/stack", logs: "/logs", gateData: "/stack/gate" },
    settings: [
      { name: "EIDO_GATE_DATA_DIR", set: true },
      { name: "EIDO_TAILNET_HOST", set: false },
    ],
    probes: [
      {
        service: "gate",
        url: "http://127.0.0.1:8791/passkey/status",
        state: "up",
        status: 200,
        latencyMs: 2,
      },
      {
        service: "core",
        url: "http://127.0.0.1:8789/connectors/health",
        state: "down",
        status: null,
        latencyMs: 1,
      },
    ],
    logs: [
      {
        service: "gate",
        file: "/stack/gate/gate.log",
        state: "ok",
        rows: rows.gate,
      },
      {
        service: "core",
        file: "/logs/core.log",
        state: rows.core.length === 0 ? "missing" : "ok",
        rows: rows.core,
      },
      { service: "web", file: "/logs/web.log", state: "ok", rows: rows.web },
      {
        service: "supervisor",
        file: "/logs/supervisor.log",
        state: "ok",
        rows: rows.supervisor ?? [],
      },
    ],
  }
}

export const populated: PanelData = {
  readAt: "2026-12-01T10:00:05.000Z",
  origin: "https://eido.example.invalid",
  server: server({ gate: gateLog, core: [], web: webLog }),
  web: { state: "up", status: 200, latencyMs: 3 },
  gate: gateUp,
  core: {
    kind: "ok",
    latencyMs: 6,
    connectors: [
      {
        name: "simplefin",
        health: "degraded",
        consecutiveFailures: 2,
        unavailable: false,
        lastError: "egress refused (connector_unknown)",
        reason: "connector_unknown",
        nextAttemptAt: "2026-12-01T10:05:00.000Z",
      },
      {
        name: "gmail",
        health: "healthy",
        consecutiveFailures: 0,
        unavailable: false,
        lastError: null,
        reason: null,
        nextAttemptAt: null,
      },
    ],
  },
}

export const emptyLogs: PanelData = {
  ...populated,
  server: server({ gate: [], core: [], web: [] }),
}

export const noServer: PanelData = { ...populated, server: null }

export const unreachable: PanelData = {
  ...populated,
  gate: gateDown,
  core: { kind: "down", latencyMs: 1 },
}
