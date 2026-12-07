// `audit-review <control-db> <data-db> [--json]` (#1094)
//
// Reviews the gate's control database and the data plane's database for the dogfood week: the
// audit chain, the executed writes against their approvals, payload hashes, counts, approvals
// per day, connector health and Gmail mark-read. Both databases are opened read-only, so run it
// on copies (the backup's restored scratch directory works). Output is counts, categories,
// reason codes and timings only.
//
// Exit 0: checks 1, 2, 3 and 7 pass. Exit 1: one of them fails. Exit 2: usage, or a database
// that is missing or is not a readable database.
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"

import { renderReport } from "./format.ts"
import { openReadOnly, review } from "./review.ts"

export type Io = {
  /** Writes one line to standard output. */
  out: (line: string) => void
  /** Writes one line to standard error. */
  err: (line: string) => void
}

const USAGE = "usage: audit-review <control-db> <data-db> [--json]"

/** Opens a database that must already exist: a missing path is an error, never a new file. */
function openExisting(path: string): DatabaseSync {
  if (!existsSync(path)) throw new Error("no such file")
  return openReadOnly(path)
}

export function main(argv: readonly string[], io: Io): number {
  const json = argv.includes("--json")
  const paths = argv.filter((a) => a !== "--json")
  const [controlArg, dataArg] = paths
  if (
    controlArg === undefined ||
    dataArg === undefined ||
    paths.length !== 2 ||
    paths.some((p) => p.startsWith("--"))
  ) {
    io.err(USAGE)
    return 2
  }
  const controlPath = resolve(controlArg)
  const dataPath = resolve(dataArg)
  let control: DatabaseSync | undefined
  let data: DatabaseSync | undefined
  try {
    control = openExisting(controlPath)
    data = openExisting(dataPath)
    const report = review(control, data)
    for (const line of json
      ? [JSON.stringify(report, null, 2)]
      : renderReport(report))
      io.out(line)
    return report.failed.length === 0 ? 0 : 1
  } catch (error) {
    // The message names the failure kind; it never carries a path, a row or a value.
    io.err(
      `audit-review: cannot review these databases (${error instanceof Error ? error.constructor.name : "error"})`
    )
    return 2
  } finally {
    control?.close()
    data?.close()
  }
}
