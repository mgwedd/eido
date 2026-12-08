/**
 * One log record shape for the gate, core, web and the stack supervisor (#1162): a JSON line with
 * `ts` (ISO), `level`, `component`, `event`, an optional `trace`, and flat primitive fields, every
 * value through the deny-list redactor. File access is injected (`LogFile`), so this module has no
 * Node imports and the web app's client code can load it.
 */
import {
  redactFields,
  redactText,
  redactValue,
  type LogFields,
  type LogValue,
} from "./redact"

export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export const LOG_COMPONENTS = ["gate", "core", "web", "supervisor"] as const
export type LogComponent = (typeof LOG_COMPONENTS)[number]

/** The request header that carries a trace id from one hop to the next. */
export const TRACE_HEADER = "x-eido-trace"

/** How long a record is kept: seven days. */
export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** How often a long-running writer trims its file again: once a day. */
export const LOG_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** A record read back from a line: the reserved keys apart, every other field in `fields`. */
export type LogRecord = {
  ts: string
  level: LogLevel
  component: LogComponent
  event: string
  trace: string | null
  fields: Record<string, LogValue>
}

/** A record's keys that a caller's fields cannot set. */
const RESERVED: ReadonlySet<string> = new Set([
  "ts",
  "level",
  "component",
  "event",
  "trace",
])

const ISO =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const EVENT = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/

const TRACE = /^[A-Za-z0-9_-]{8,64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.some((level) => level === value)
}

function isComponent(value: unknown): value is LogComponent {
  return LOG_COMPONENTS.some((component) => component === value)
}

/** Whether a value is a usable trace id: 8 to 64 URL-safe characters. */
export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE.test(value)
}

/** A new random trace id: 16 hex characters. */
export function newTraceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  )
}

/** The trace id a request carries in `TRACE_HEADER`, or a new one when it has none or a bad one. */
export function traceFrom(header: string | null | undefined): string {
  return isTraceId(header) ? header : newTraceId()
}

/**
 * The level an event without a declared one reads as: failures and denials are errors, an
 * unavailable dependency or a 4xx a warning, the rest information.
 */
export function eventLevel(event: string, status: number | null): LogLevel {
  if (/(?:failed|_denied|_broken|[._]error)$/.test(event)) return "error"
  if (status !== null && status >= 500) return "error"
  if (/_unavailable$/.test(event)) return "warn"
  if (status !== null && status >= 400) return "warn"
  return "info"
}

/** The level a free-text line reads as. */
export function textLevel(text: string): LogLevel {
  if (
    /\b(?:error|err!|fatal|exception|unhandled|failed|ECONNREFUSED|EADDRINUSE|EACCES)\b/i.test(
      text
    )
  )
    return "error"
  if (/\b(?:warn|warning|deprecated)\b/i.test(text)) return "warn"
  return "info"
}

/** One record as its JSON line (no newline): reserved keys first, then the redacted fields. */
export function formatRecord(record: LogRecord): string {
  const line: Record<string, LogValue> = {
    ts: record.ts,
    level: record.level,
    component: record.component,
    event: record.event,
  }
  if (record.trace !== null) line["trace"] = record.trace
  for (const [name, value] of Object.entries(redactFields(record.fields)))
    if (!RESERVED.has(name)) line[name] = value
  return JSON.stringify(line)
}

/** Options for one record. */
export type RecordOptions = {
  readonly level?: LogLevel | undefined
  readonly trace?: string | null | undefined
}

/**
 * A record for `event` at `now`: the level is the declared one or read from the event name and
 * a numeric `status` field; reserved names in `fields` are dropped.
 */
export function makeRecord(
  component: LogComponent,
  event: string,
  fields: LogFields,
  now: Date,
  options: RecordOptions = {}
): LogRecord {
  const status = fields["status"]
  const kept: Record<string, LogValue> = {}
  for (const [name, value] of Object.entries(fields))
    if (!RESERVED.has(name)) kept[name] = value
  return {
    ts: now.toISOString(),
    level:
      options.level ??
      eventLevel(event, typeof status === "number" ? status : null),
    component,
    event,
    trace: isTraceId(options.trace) ? options.trace : null,
    fields: redactFields(kept),
  }
}

/**
 * A line of output from a process we do not run code in (Next, `node --watch`, pdfjs) as an
 * `output` record: stderr is at least a warning, stdout reads its level from the words.
 */
export function outputRecord(
  component: LogComponent,
  stream: "stdout" | "stderr",
  text: string,
  now: Date
): LogRecord {
  const read = textLevel(text)
  return {
    ts: now.toISOString(),
    level: stream === "stderr" && read !== "error" ? "warn" : read,
    component,
    event: "output",
    trace: null,
    fields: { msg: redactText(text) },
  }
}

/**
 * A line read back as a record, or null when it is not one. Every field is redacted again by the
 * deny-list, so a record written before a rule existed, or by a writer that skipped it, still
 * comes out clean.
 */
export function parseRecord(line: string): LogRecord | null {
  if (!line.trimStart().startsWith("{")) return null
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { ts, level, component, event, trace } = value
  if (typeof ts !== "string" || !ISO.test(ts)) return null
  if (!isLevel(level) || !isComponent(component)) return null
  if (typeof event !== "string" || !EVENT.test(event)) return null
  const fields: Record<string, LogValue> = {}
  for (const [name, field] of Object.entries(value))
    if (!RESERVED.has(name)) fields[name] = redactValue(name, field)
  return {
    ts,
    level,
    component,
    event,
    trace: isTraceId(trace) ? trace : null,
    fields,
  }
}

function prettyValue(value: LogValue): string {
  if (typeof value !== "string") return String(value)
  return /[\s"=]/.test(value) || value === "" ? JSON.stringify(value) : value
}

/**
 * One record as a readable terminal line: `10:00:01.234 INFO  core  request.end route=/x …`,
 * the trace shortened to eight characters and `msg` last.
 */
export function prettyRecord(record: LogRecord): string {
  const time = record.ts.slice(11, 23)
  const parts = [
    time,
    record.level.toUpperCase().padEnd(5),
    record.component.padEnd(4),
    record.event,
  ]
  for (const [name, value] of Object.entries(record.fields))
    if (name !== "msg") parts.push(`${name}=${prettyValue(value)}`)
  if (record.trace !== null) parts.push(`trace=${record.trace.slice(0, 8)}`)
  const msg = record.fields["msg"]
  if (msg !== undefined && msg !== null) parts.push(String(msg))
  return parts.join(" ")
}

/** When a line was written, read from its `ts` (or a legacy `at`), or null for an undated line. */
function lineTime(line: string): number | null {
  if (!line.trimStart().startsWith("{")) return null
  try {
    const value: unknown = JSON.parse(line)
    if (!isRecord(value)) return null
    const raw = value["ts"] ?? value["at"]
    if (typeof raw !== "string" || !ISO.test(raw)) return null
    return Date.parse(raw)
  } catch {
    return null
  }
}

/**
 * A log file's text with every line older than `retentionMs` before `now` removed. An undated
 * line goes with the dated line before it; undated lines before the first dated one are dropped.
 */
export function pruneLines(
  text: string,
  now: Date,
  retentionMs: number = LOG_RETENTION_MS
): string {
  const cutoff = now.getTime() - retentionMs
  let keep = false
  const kept: string[] = []
  for (const line of text.split("\n")) {
    if (line === "") continue
    const time = lineTime(line)
    if (time !== null) keep = time >= cutoff
    if (keep) kept.push(line)
  }
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`
}

/** The file a logger writes to, injected so this module stays free of Node APIs. */
export type LogFile = {
  /** Append one line (with its newline). */
  append(line: string): void
  /** The whole file, or null when it does not exist. */
  read(): string | null
  /** Replace the whole file. */
  replace(text: string): void
}

/** Trim `file` to the last `retentionMs`; writes only when something was removed. */
export function pruneLogFile(
  file: LogFile,
  now: Date,
  retentionMs: number = LOG_RETENTION_MS
): void {
  const text = file.read()
  if (text === null) return
  const kept = pruneLines(text, now, retentionMs)
  if (kept !== text) file.replace(kept)
}

/** Logs one event: flat primitive fields only, the level read from the event when not given. */
export type Logger = (
  event: string,
  fields?: LogFields,
  level?: LogLevel
) => void

export type LoggerOptions = {
  readonly component: LogComponent
  readonly file: LogFile
  readonly now?: () => Date
  /** The current request's trace id, when there is one. */
  readonly trace?: () => string | null | undefined
  /** Called with each record after it is written, for a terminal echo. */
  readonly echo?: (record: LogRecord) => void
  readonly retentionMs?: number
}

/**
 * A logger that appends JSON records to `file`. It trims the file to the retention window when it
 * is created and again once a day while it runs.
 */
export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? (() => new Date())
  const retentionMs = options.retentionMs ?? LOG_RETENTION_MS
  let prunedAt = now().getTime()
  pruneLogFile(options.file, new Date(prunedAt), retentionMs)
  return (event, fields = {}, level) => {
    const at = now()
    if (at.getTime() - prunedAt >= LOG_PRUNE_INTERVAL_MS) {
      prunedAt = at.getTime()
      pruneLogFile(options.file, at, retentionMs)
    }
    const record = makeRecord(options.component, event, fields, at, {
      level,
      trace: options.trace?.(),
    })
    options.file.append(`${formatRecord(record)}\n`)
    options.echo?.(record)
  }
}

/**
 * A caught error as log fields: its class name, its `code` when it has a string or number one,
 * and its message through the redactor. Never the stack or any attached data.
 */
export function errorFields(error: unknown): Record<string, LogValue> {
  if (!(error instanceof Error)) return { error: "non_error" }
  const fields: Record<string, LogValue> = {
    error: error.name,
    msg: redactText(error.message),
  }
  const code: unknown = Reflect.get(error, "code")
  if (typeof code === "string" || typeof code === "number")
    fields["errorCode"] = code
  return fields
}
