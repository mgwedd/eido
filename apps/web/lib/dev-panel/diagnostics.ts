import { LOG_COMPONENTS, isTraceId, type LogValue } from "@eido/schemas"

import { EGRESS_HINTS, type EgressReason } from "@/lib/dev-panel/egress"
import {
  LEVELS,
  SERVICES,
  type Level,
  type LogRow,
  type Service,
} from "@/lib/dev-panel/logs"

/** The dev panel's own route; 404 unless the panel is enabled and the caller is the owner. */
export const DIAGNOSTICS_URL = "/dev/diagnostics"

/** A loopback probe from the web server: the status code and the time, never the body. */
export type Probe = {
  service: "gate" | "core"
  url: string
  state: "up" | "down"
  status: number | null
  latencyMs: number
}

/** One log file: its rows, or why there are none. */
export type LogSource = {
  service: Service
  file: string
  state: "ok" | "missing" | "unreadable"
  rows: LogRow[]
}

/** The names of the settings the web process sees, with whether each is set. Never a value. */
export type Setting = { name: string; set: boolean }

/** What `GET /dev/diagnostics` answers. */
export type Diagnostics = {
  generatedAt: string
  mode: "development"
  dirs: { stack: string; logs: string; gateData: string }
  settings: Setting[]
  probes: Probe[]
  logs: LogSource[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === "string"
const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string"
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

function oneOf<T extends string>(
  values: readonly T[],
  value: unknown
): value is T {
  return (
    typeof value === "string" && (values as readonly string[]).includes(value)
  )
}

function isReason(value: unknown): value is EgressReason | null {
  return (
    value === null ||
    (typeof value === "string" && Object.hasOwn(EGRESS_HINTS, value))
  )
}

function parseFields(value: unknown): Record<string, LogValue> | null {
  if (!isRecord(value)) return null
  const fields: Record<string, LogValue> = {}
  for (const [name, field] of Object.entries(value)) {
    if (
      field !== null &&
      typeof field !== "string" &&
      typeof field !== "boolean" &&
      !isNumber(field)
    )
      return null
    fields[name] = field
  }
  return fields
}

function parseRow(value: unknown): LogRow | null {
  if (!isRecord(value)) return null
  const { service, at, level, component, event, trace, text, reason } = value
  if (!oneOf<Service>(SERVICES, service) || !oneOf<Level>(LEVELS, level))
    return null
  if (!oneOf(LOG_COMPONENTS, component)) return null
  if (!isStringOrNull(at) || !isString(event) || !isString(text)) return null
  if (trace !== null && !isTraceId(trace)) return null
  if (!isReason(reason)) return null
  const fields = parseFields(value["fields"])
  if (fields === null) return null
  return { service, at, level, component, event, trace, fields, text, reason }
}

function parseSource(value: unknown): LogSource | null {
  if (!isRecord(value) || !Array.isArray(value["rows"])) return null
  const { service, file, state } = value
  if (!oneOf<Service>(SERVICES, service) || !isString(file)) return null
  if (!oneOf(["ok", "missing", "unreadable"] as const, state)) return null
  const rows: LogRow[] = []
  for (const entry of value["rows"]) {
    const row = parseRow(entry)
    if (row === null) return null
    rows.push(row)
  }
  return { service, file, state, rows }
}

function parseProbe(value: unknown): Probe | null {
  if (!isRecord(value)) return null
  const { service, url, state, status, latencyMs } = value
  if (!oneOf(["gate", "core"] as const, service) || !isString(url)) return null
  if (!oneOf(["up", "down"] as const, state) || !isNumber(latencyMs))
    return null
  if (status !== null && !isNumber(status)) return null
  return { service, url, state, status, latencyMs }
}

function parseSetting(value: unknown): Setting | null {
  if (!isRecord(value)) return null
  const { name, set } = value
  return isString(name) && typeof set === "boolean" ? { name, set } : null
}

function all<T>(
  value: unknown,
  parse: (entry: unknown) => T | null
): T[] | null {
  if (!Array.isArray(value)) return null
  const out: T[] = []
  for (const entry of value) {
    const parsed = parse(entry)
    if (parsed === null) return null
    out.push(parsed)
  }
  return out
}

/** The route's answer checked field by field; null when any part does not match. */
export function parseDiagnostics(value: unknown): Diagnostics | null {
  if (!isRecord(value) || value["mode"] !== "development") return null
  const { generatedAt, dirs } = value
  if (!isString(generatedAt) || !isRecord(dirs)) return null
  const { stack, logs: logDir, gateData } = dirs
  if (!isString(stack) || !isString(logDir) || !isString(gateData)) return null
  const settings = all(value["settings"], parseSetting)
  const probes = all(value["probes"], parseProbe)
  const logs = all(value["logs"], parseSource)
  if (settings === null || probes === null || logs === null) return null
  return {
    generatedAt,
    mode: "development",
    dirs: { stack, logs: logDir, gateData },
    settings,
    probes,
    logs,
  }
}
