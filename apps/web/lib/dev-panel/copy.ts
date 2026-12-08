// The clipboard text of the dev panel's Copy logs and Copy trace (issue 1162): records as JSON lines,
// oldest first across every log file, each written by `formatRecord`, so every field passes the
// shared deny-list redactor once more on its way out.
import { formatRecord } from "@eido/schemas"

import type { LogRow } from "@/lib/dev-panel/logs"

/** The windows Copy logs offers, shortest (the default) first. */
export const COPY_WINDOWS = [
  { value: "30s", label: "30 s", ms: 30_000 },
  { value: "2m", label: "2 min", ms: 120_000 },
  { value: "10m", label: "10 min", ms: 600_000 },
] as const

export type CopyWindow = (typeof COPY_WINDOWS)[number]

export const DEFAULT_WINDOW: CopyWindow = COPY_WINDOWS[0]

export type Copied = { text: string; count: number }

/**
 * Dated rows (given newest first, as the panel holds them) as redacted JSON lines, oldest first;
 * rows that share a time come out in the reverse of their given order.
 */
function jsonl(rows: readonly LogRow[]): Copied {
  const dated = rows.flatMap((row, index) =>
    row.at === null ? [] : [{ row, at: row.at, index }]
  )
  dated.sort((a, b) =>
    a.at === b.at ? b.index - a.index : a.at < b.at ? -1 : 1
  )
  const lines = dated.map(({ row, at }) =>
    formatRecord({
      ts: at,
      level: row.level,
      component: row.component,
      event: row.event,
      trace: row.trace,
      fields: row.fields,
    })
  )
  return {
    text: lines.length === 0 ? "" : `${lines.join("\n")}\n`,
    count: lines.length,
  }
}

/**
 * Copy logs: every dated row written in the `window` before `now`, from all files. A line with no
 * timestamp of its own cannot be placed in the window and is left out.
 */
export function copyLogs(
  rows: readonly LogRow[],
  now: Date,
  window: CopyWindow = DEFAULT_WINDOW
): Copied {
  const since = now.getTime() - window.ms
  return jsonl(
    rows.filter((row) => row.at !== null && Date.parse(row.at) >= since)
  )
}

/** Copy trace: every row that carries `trace`, from all files. */
export function copyTrace(rows: readonly LogRow[], trace: string): Copied {
  return jsonl(rows.filter((row) => row.trace === trace))
}

/** The notice after a copy: how many records went to the clipboard. */
export function copiedNotice(what: "logs" | "trace", count: number): string {
  const records = count === 1 ? "1 record" : `${count} records`
  return what === "logs"
    ? `Copied ${records}.`
    : `Copied ${records} of the trace.`
}
