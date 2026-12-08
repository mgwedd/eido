// A stack process's output as JSON-lines records (#1162). A line a service already wrote as a
// record passes through, re-redacted by the deny-list; any other line (Next, `node --watch`, a
// stack trace) becomes an `output` record. The file gets JSONL only; the dev terminal gets the
// readable form. No Node APIs: the file and the clock are passed in.
import {
  createLogger,
  formatRecord,
  LOG_PRUNE_INTERVAL_MS,
  makeRecord,
  outputRecord,
  parseRecord,
  prettyRecord,
  pruneLogFile,
  type LogComponent,
  type LogFields,
  type LogFile,
  type LogRecord,
  type Logger,
  textLevel,
} from "@eido/schemas"

import { lineWriter } from "./supervise.ts"

export type Stream = "stdout" | "stderr"

/** One line of a process's output as a record, or null for a blank line. */
export function stackRecord(
  component: LogComponent,
  stream: Stream,
  line: string,
  now: Date
): LogRecord | null {
  const text = line.replace(/\r$/, "")
  if (text.trim() === "") return null
  return parseRecord(text) ?? outputRecord(component, stream, text, now)
}

export type StackLogOptions = {
  readonly component: LogComponent
  readonly file: LogFile
  readonly now: () => Date
  /** Receives each record as a readable line (the dev terminal); left out in the background. */
  readonly terminal?: (line: string) => void
}

export type StackLog = {
  /** A line splitter per stream: push chunks as they come, flush at the stream's end. */
  readonly stdout: ReturnType<typeof lineWriter>
  readonly stderr: ReturnType<typeof lineWriter>
  /** A record the supervisor writes about the process, such as its start. */
  readonly note: (event: string, fields?: LogFields) => void
}

/**
 * The log of one stack process: trims the file to the retention window when it opens and once a
 * day after, writes every record as JSONL and echoes it to `terminal` when given.
 */
export function stackLog(options: StackLogOptions): StackLog {
  let prunedAt = options.now().getTime()
  pruneLogFile(options.file, new Date(prunedAt))
  const write = (record: LogRecord) => {
    const at = Date.parse(record.ts)
    if (at - prunedAt >= LOG_PRUNE_INTERVAL_MS) {
      prunedAt = at
      pruneLogFile(options.file, new Date(at))
    }
    options.file.append(`${formatRecord(record)}\n`)
    options.terminal?.(prettyRecord(record))
  }
  const stream = (name: Stream) =>
    lineWriter("", (line) => {
      const record = stackRecord(options.component, name, line, options.now())
      if (record !== null) write(record)
    })
  return {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    note: (event, fields = {}) =>
      write(makeRecord("supervisor", event, fields, options.now())),
  }
}

/** The names of the `EIDO_*` settings set in `env`, sorted and comma-joined; never a value. */
export function settingNames(
  env: Readonly<Record<string, string | undefined>>
): string {
  return Object.keys(env)
    .filter(
      (name) => /^EIDO_[A-Z0-9_]+$/.test(name) && (env[name] ?? "") !== ""
    )
    .sort()
    .join(",")
}

export type SupervisorLog = {
  /** One supervisor event with flat fields. */
  readonly event: Logger
  /** A line of the supervisor's own text output (`llama | …`), as an `output` record. */
  readonly line: (text: string) => void
}

/**
 * The supervisor's JSON-lines log (`supervisor.log` in the stack's log directory): records with
 * `component: "supervisor"`, trimmed to the retention window when it opens and daily after.
 */
export function supervisorLog(options: {
  readonly file: LogFile
  readonly now: () => Date
  readonly echo?: (line: string) => void
}): SupervisorLog {
  const event = createLogger({
    component: "supervisor",
    file: options.file,
    now: options.now,
    ...(options.echo === undefined
      ? {}
      : { echo: (record: LogRecord) => options.echo?.(prettyRecord(record)) }),
  })
  return {
    event,
    line: (text) => event("output", { msg: text }, textLevel(text)),
  }
}
