import { egressReasonIn, type EgressReason } from "@/lib/dev-panel/egress"
import { identifier, redactPath, redactText } from "@/lib/dev-panel/redact"

export const SERVICES = ["gate", "core", "web"] as const
export type Service = (typeof SERVICES)[number]

export const LEVELS = ["error", "warn", "info"] as const
export type Level = (typeof LEVELS)[number]

/** One log line after redaction. `at` is null for a line with no timestamp of its own. */
export type LogRow = {
  service: Service
  at: string | null
  level: Level
  event: string | null
  text: string
  reason: EgressReason | null
}

/** Most rows kept per file, newest first. */
export const MAX_ROWS = 200

const ISO =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The level of a gate event, which carries none: failures and denials are errors, an
 * unavailable dependency or a 4xx is a warning, the rest is information.
 */
export function eventLevel(event: string | null, status: number | null): Level {
  if (event !== null && /(?:failed|_denied|_broken|\.failed)$/.test(event))
    return "error"
  if (status !== null && status >= 500) return "error"
  if (event !== null && /_unavailable$/.test(event)) return "warn"
  if (status !== null && status >= 400) return "warn"
  return "info"
}

/** The level a free-text line reads as. */
export function textLevel(text: string): Level {
  if (
    /\b(?:error|err!|fatal|exception|unhandled|failed|ECONNREFUSED|EADDRINUSE|EACCES)\b/i.test(
      text
    )
  )
    return "error"
  if (/\b(?:warn|warning|deprecated)\b/i.test(text)) return "warn"
  return "info"
}

function declaredLevel(value: unknown): Level | null {
  if (typeof value === "number")
    return value >= 50 ? "error" : value >= 40 ? "warn" : "info"
  if (typeof value !== "string") return null
  const lower = value.toLowerCase()
  if (lower === "error" || lower === "fatal") return "error"
  if (lower === "warn" || lower === "warning") return "warn"
  return "info"
}

/**
 * A JSON log line through the field allowlist: `at`/`time`, `event`, `listener`, `method`,
 * `path` (query dropped), `status`, `error` (a name), `reason`, `level`, and `msg`/`message`
 * as redacted free text. Every other field is dropped unread.
 */
function fromJson(service: Service, line: Record<string, unknown>): LogRow {
  const rawAt = line["at"] ?? line["time"]
  const at = typeof rawAt === "string" && ISO.test(rawAt) ? rawAt : null
  const event = identifier(line["event"])
  const status =
    typeof line["status"] === "number" && Number.isInteger(line["status"])
      ? line["status"]
      : null
  const parts: string[] = []
  const listener = identifier(line["listener"])
  if (listener !== null) parts.push(listener)
  const method = identifier(line["method"])
  if (method !== null) parts.push(method)
  if (typeof line["path"] === "string") parts.push(redactPath(line["path"]))
  if (status !== null) parts.push(String(status))
  const error = identifier(line["error"])
  if (error !== null) parts.push(`error=${error}`)
  const reason = identifier(line["reason"])
  if (reason !== null) parts.push(`reason=${reason}`)
  const message = line["msg"] ?? line["message"]
  if (typeof message === "string") parts.push(redactText(message))
  const text = parts.join(" ")
  return {
    service,
    at,
    level: declaredLevel(line["level"]) ?? eventLevel(event, status),
    event,
    text,
    reason: egressReasonIn(text),
  }
}

function fromText(service: Service, line: string): LogRow {
  const text = redactText(line)
  return {
    service,
    at: null,
    level: textLevel(line),
    event: null,
    text,
    reason: egressReasonIn(text),
  }
}

function parseLine(service: Service, line: string): LogRow | null {
  if (line.trim() === "") return null
  if (line.trimStart().startsWith("{")) {
    try {
      const value: unknown = JSON.parse(line)
      if (isRecord(value)) return fromJson(service, value)
    } catch {
      // Not JSON after all: read it as text.
    }
  }
  return fromText(service, line)
}

/** The rows of one file's tail, newest first, at most `MAX_ROWS`. */
export function parseLog(service: Service, tail: string): LogRow[] {
  const rows: LogRow[] = []
  for (const line of tail.split(/\r?\n/)) {
    const row = parseLine(service, line)
    if (row !== null) rows.push(row)
  }
  return rows.slice(-MAX_ROWS).reverse()
}

/**
 * Every file's rows in one list, newest first. A row without a timestamp sorts with the nearest
 * older timestamped line of its file; a file with none sorts after the rest, in its own order.
 */
export function mergeLogs(files: readonly (readonly LogRow[])[]): LogRow[] {
  const keyed: { row: LogRow; key: string; file: number; index: number }[] = []
  files.forEach((rows, file) => {
    // rows are newest first; walk oldest first so a line inherits the time before it.
    let last = ""
    const keys: string[] = []
    for (let i = rows.length - 1; i >= 0; i--) {
      const at = rows[i]?.at
      if (at) last = at
      keys[i] = last
    }
    rows.forEach((row, index) =>
      keyed.push({ row, key: keys[index] ?? "", file, index })
    )
  })
  keyed.sort((a, b) => {
    if (a.key !== b.key) return a.key < b.key ? 1 : -1
    if (a.file !== b.file) return a.file - b.file
    return a.index - b.index
  })
  return keyed.map((entry) => entry.row)
}
