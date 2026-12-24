import { ACCESS_PARTIES } from "@eido/schemas"
import type { AuditEntry, AuditRun } from "@/lib/activity"
import { kindAction } from "@/lib/today"

/** One line of the list: a row on its own, or a run shown at `entry`'s place with its loaded rows. */
export type ActivityLine = {
  entry: AuditEntry
  run?: { of: AuditRun; entries: readonly AuditEntry[] }
}

/**
 * The rows with each run folded into one line. The line stands where the run ended: a change
 * undone the next day does not move it there. A row can have been read before its run had a second
 * change, so the run's own id is matched too: it is the first change's.
 */
export function activityLines(
  entries: readonly AuditEntry[],
  runs: readonly AuditRun[]
): ActivityLine[] {
  const known = new Map(runs.map((run) => [run.id, run]))
  const runOf = (entry: AuditEntry) =>
    known.get(entry.run ?? "") ?? known.get(entry.target)
  const folded = new Map<AuditRun, AuditEntry[]>()
  for (const entry of entries) {
    const run = runOf(entry)
    if (run === undefined) continue
    const rows = folded.get(run)
    if (rows === undefined) folded.set(run, [entry])
    else rows.push(entry)
  }
  const placed = new Map<AuditEntry, ActivityLine["run"]>()
  for (const [run, rows] of folded) {
    const ended = Date.parse(run.to)
    const place = rows.find((row) => Date.parse(row.ts) <= ended) ?? rows[0]
    if (place !== undefined) placed.set(place, { of: run, entries: rows })
  }
  return entries.flatMap((entry) => {
    if (runOf(entry) === undefined) return [{ entry }]
    const run = placed.get(entry)
    return run === undefined ? [] : [{ entry, run }]
  })
}

/** The runs known after another read: a run read again is as the newer answer says. */
export function mergeRuns(
  known: readonly AuditRun[],
  fresh: readonly AuditRun[]
): AuditRun[] {
  const read = new Set(fresh.map((run) => run.id))
  return [...fresh, ...known.filter((run) => !read.has(run.id))]
}

/** Who made the changes; a party this version has no name for is shown as the gate sent it. */
export const partyName = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party

export const changesText = (count: number): string =>
  count === 1 ? "1 change" : `${String(count)} changes`

/** "Add a to-do 8 · Complete a to-do 4", most first. */
export const kindsText = (kinds: AuditRun["kinds"]): string =>
  [...kinds]
    .sort((a, b) => b.count - a.count)
    .map(({ kind, count }) => `${kindAction(kind)} ${String(count)}`)
    .join(" · ")
