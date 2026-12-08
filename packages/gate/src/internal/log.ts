import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { createLogger, type LogFile, type Logger } from "@eido/schemas"
import { currentTrace } from "./trace"

/** A log file only its owner can read: created 0600, and an older file tightened when opened. */
export function ownerOnlyLogFile(path: string): LogFile {
  // `mode` applies only when the file is created; tighten a file left by an older run.
  if (existsSync(path)) chmodSync(path, 0o600)
  return {
    append: (line) => appendFileSync(path, line, { mode: 0o600 }),
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    replace: (text) => writeFileSync(path, text, { mode: 0o600 }),
  }
}

/**
 * The gate's JSON-lines log in its own file (mode 0600), in the shared record shape (#1162):
 * `ts`, `level`, `component: "gate"`, `event`, the current request's `trace`, and redacted flat
 * fields. Records older than seven days are trimmed when it opens and daily after. Callers pass
 * ids, routes, statuses and counts only: never token values or payload bodies.
 */
export function fileLog(
  path: string,
  now: () => Date = () => new Date()
): Logger {
  return createLogger({
    component: "gate",
    file: ownerOnlyLogFile(path),
    now,
    trace: currentTrace,
  })
}
