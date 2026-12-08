// A log file on disk for the stack's writers (#1162): created 0600 with its directory, appended
// line by line, and read and replaced whole when it is trimmed to the retention window.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import type { LogFile } from "@eido/schemas"

export function diskLogFile(path: string): LogFile {
  mkdirSync(dirname(path), { recursive: true })
  // `mode` applies only when the file is created; tighten one an older run left readable.
  if (existsSync(path)) chmodSync(path, 0o600)
  return {
    append: (line) => appendFileSync(path, line, { mode: 0o600 }),
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    replace: (text) => writeFileSync(path, text, { mode: 0o600 }),
  }
}
