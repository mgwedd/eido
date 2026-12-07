import { EGRESS_HINTS } from "@/lib/dev-panel/egress"
import type { LogRow } from "@/lib/dev-panel/logs"
import {
  controlText,
  coreAnswered,
  gateAnswered,
  healthSummary,
  loopbackUp,
  passkeyText,
  servePath,
  type PanelData,
} from "@/lib/dev-panel/panel"

/** Most log rows the copied report carries. */
export const REPORT_ROWS = 50

function reach(
  label: string,
  up: boolean,
  latencyMs: number,
  detail: string
): string {
  return `${label}: ${up ? "up" : "down"} (${latencyMs} ms)${detail === "" ? "" : `, ${detail}`}`
}

function logLine(row: LogRow): string {
  const parts = [row.at ?? "-", row.service, row.level]
  if (row.event !== null) parts.push(row.event)
  parts.push(row.text)
  if (row.reason !== null)
    parts.push(`[${row.reason}: ${EGRESS_HINTS[row.reason]}]`)
  return parts.join(" ")
}

/**
 * The plain-text report Copy report puts on the clipboard. Built only from what the panel
 * already shows, which is redacted before it reaches the browser: setting names without values,
 * redacted log text, connector errors redacted again here.
 */
export function buildReport(data: PanelData, rows: readonly LogRow[]): string {
  const lines: string[] = [
    `Eido dev report ${data.readAt}`,
    healthSummary(data).message,
    "",
  ]
  const { web, gate, core, server } = data
  lines.push(
    reach(
      "web",
      web.state === "up",
      web.latencyMs,
      web.state === "up" ? `healthz ${web.status}` : ""
    )
  )
  lines.push(
    reach(
      "gate",
      gateAnswered(gate),
      gate.latencyMs,
      `passkey ${passkeyText(gate.credential)}, control ${controlText(gate.control)}`
    )
  )
  lines.push(
    reach(
      "core",
      coreAnswered(core),
      core.latencyMs,
      core.kind === "refused"
        ? `refused ${core.status}`
        : core.kind === "invalid"
          ? "answer did not match its schema"
          : ""
    )
  )
  lines.push(
    `serve via ${data.origin}: gate ${servePath(gateAnswered(gate), loopbackUp(server, "gate"))}, core ${servePath(coreAnswered(core), loopbackUp(server, "core"))}`
  )
  if (core.kind === "ok") {
    lines.push("", "Connectors")
    for (const c of core.connectors) {
      const error = c.lastError === null ? "" : ` ${c.lastError}`
      const hint =
        c.reason === null ? "" : ` [${c.reason}: ${EGRESS_HINTS[c.reason]}]`
      lines.push(
        `${c.name}: ${c.health}, ${c.consecutiveFailures} failures${error}${hint}`
      )
    }
  }
  if (server === null) {
    lines.push("", "Server diagnostics: not available")
  } else {
    lines.push("", "Server diagnostics")
    lines.push(
      `stack ${server.dirs.stack}`,
      `logs ${server.dirs.logs}`,
      `gate data ${server.dirs.gateData}`
    )
    for (const probe of server.probes)
      lines.push(
        `loopback ${probe.service}: ${probe.state}${probe.status === null ? "" : ` ${probe.status}`} (${probe.latencyMs} ms)`
      )
    for (const source of server.logs)
      lines.push(`${source.service} log: ${source.state}`)
    lines.push(
      `settings set: ${
        server.settings
          .filter((s) => s.set)
          .map((s) => s.name)
          .join(", ") || "none"
      }`,
      `settings unset: ${
        server.settings
          .filter((s) => !s.set)
          .map((s) => s.name)
          .join(", ") || "none"
      }`
    )
  }
  lines.push(
    "",
    `Log (${Math.min(rows.length, REPORT_ROWS)} of ${rows.length} shown rows)`
  )
  for (const row of rows.slice(0, REPORT_ROWS)) lines.push(logLine(row))
  return lines.join("\n")
}
