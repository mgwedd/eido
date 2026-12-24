// A log file on disk for the stack's writers (#1162): created 0600 with its directory, appended
// line by line, and read and replaced whole when it is trimmed to the retention window.
//
// These are process logs, not the gate's audit log. A write the disk has no room for is dropped,
// because throwing here ends the log pipe or the supervisor, and with it the service it writes
// for. One record says how many lines are missing once writing works again.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import { formatRecord, makeRecord, type LogFile } from "@eido/schemas"

export type LogWrites = {
  append: (path: string, text: string) => void
  replace: (path: string, text: string) => void
}

const DISK: LogWrites = {
  append: (path, text) => appendFileSync(path, text, { mode: 0o600 }),
  replace: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
}

/** Whether `error` says the disk, or the user's quota on it, is full. */
const isFull = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOSPC" || error.code === "EDQUOT")

/** Runs `write`; false when the disk is full. Any other error is thrown. */
function fits(write: () => void): boolean {
  try {
    write()
    return true
  } catch (error) {
    if (!isFull(error)) throw error
    return false
  }
}

export function diskLogFile(path: string, writes: LogWrites = DISK): LogFile {
  mkdirSync(dirname(path), { recursive: true })
  // `mode` applies only when the file is created; tighten one an older run left readable.
  if (existsSync(path)) chmodSync(path, 0o600)
  let dropped = 0
  return {
    append: (line) => {
      if (dropped > 0) {
        const note = formatRecord(
          makeRecord(
            "supervisor",
            "log.lines_dropped",
            { lines: dropped, reason: "disk_full" },
            new Date(),
            { level: "warn" }
          )
        )
        // The failed write can have left part of a line, so the note starts on a line of its own.
        if (!fits(() => writes.append(path, `\n${note}\n`))) {
          dropped++
          return
        }
        dropped = 0
      }
      if (!fits(() => writes.append(path, line))) dropped++
    },
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    replace: (text) => {
      fits(() => writes.replace(path, text))
    },
  }
}
