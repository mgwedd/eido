import { currentTrace } from "@eido/gate"
import { createLogger, type Logger } from "@eido/schemas"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"

/**
 * What an error is, for the log: its code, or else its name. Never its message, which can hold a
 * subject, an address or a question.
 */
export function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return "unknown"
  return "code" in error && typeof error.code === "string"
    ? error.code
    : error.name
}

/**
 * Core's JSON-lines log (#1162) at `path`, mode 0600: `ts`, `level`, `component: "core"`,
 * `event`, the current request's `trace`, and flat fields through the deny-list redactor.
 * Records older than seven days are trimmed when it opens and daily after.
 */
export function coreLog(
  path: string,
  now: () => Date = () => new Date()
): Logger {
  // `mode` applies only when the file is created; tighten a file left by an older run.
  if (existsSync(path)) chmodSync(path, 0o600)
  return createLogger({
    component: "core",
    file: {
      append: (line) => appendFileSync(path, line, { mode: 0o600 }),
      read: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
      replace: (text) => writeFileSync(path, text, { mode: 0o600 }),
    },
    now,
    trace: currentTrace,
  })
}
