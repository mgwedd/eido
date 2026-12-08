// The dev panel's log rows (issue 1162). A line written as a record (`ts`, `level`, `component`,
// `event`, `trace`, flat fields) is read by `parseRecord`, which runs every field through the
// shared deny-list redactor; no field allowlist. Any other line (an older log, a crash before the
// logger started) becomes an undated `output` row with its text redacted.
import {
  LOG_COMPONENTS,
  LOG_LEVELS,
  parseRecord,
  redactText,
  textLevel,
  type LogComponent,
  type LogLevel,
  type LogValue,
} from "@eido/schemas"

import { egressReasonIn, type EgressReason } from "@/lib/dev-panel/egress"

/** The log files the panel reads: one per service, plus the stack supervisor's. */
export const SERVICES = LOG_COMPONENTS
export type Service = LogComponent

export const LEVELS = LOG_LEVELS
export type Level = LogLevel

/**
 * One log line after redaction. `service` is the file it came from; `component` the writer that
 * wrote it. `at` is null for a line with no timestamp of its own. `text` is the fields as
 * `name=value` and the message last, as the panel shows them.
 */
export type LogRow = {
  service: Service
  at: string | null
  level: Level
  component: LogComponent
  event: string
  trace: string | null
  fields: Record<string, LogValue>
  text: string
  reason: EgressReason | null
}

/** Most rows kept per file, newest first. */
export const MAX_ROWS = 200

function shown(value: LogValue): string {
  if (typeof value !== "string") return String(value)
  return /[\s"=]/.test(value) || value === "" ? JSON.stringify(value) : value
}

/** The fields as the panel shows them: `name=value`, the message last. */
export function fieldText(fields: Readonly<Record<string, LogValue>>): string {
  const parts: string[] = []
  for (const [name, value] of Object.entries(fields))
    if (name !== "msg") parts.push(`${name}=${shown(value)}`)
  const msg = fields["msg"]
  if (typeof msg === "string") parts.push(msg)
  return parts.join(" ")
}

function reasonOf(fields: Readonly<Record<string, LogValue>>, text: string) {
  const reason = fields["reason"]
  return (
    (typeof reason === "string" ? egressReasonIn(reason) : null) ??
    egressReasonIn(text)
  )
}

function parseLine(service: Service, line: string): LogRow | null {
  if (line.trim() === "") return null
  const record = parseRecord(line)
  if (record !== null) {
    const text = fieldText(record.fields)
    return {
      service,
      at: record.ts,
      level: record.level,
      component: record.component,
      event: record.event,
      trace: record.trace,
      fields: record.fields,
      text,
      reason: reasonOf(record.fields, text),
    }
  }
  const msg = redactText(line)
  return {
    service,
    at: null,
    level: textLevel(line),
    component: service,
    event: "output",
    trace: null,
    fields: { msg },
    text: msg,
    reason: egressReasonIn(msg),
  }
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
