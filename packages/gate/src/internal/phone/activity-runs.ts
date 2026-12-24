import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import type { GateAuditPage } from "@eido/schemas"
import { partyOf } from "../intents"

// What one party changed one after another, as Activity shows it in one line (ADR 0023). A run is
// worked out from the log each time and stored nowhere, so it can only say what the log says.

export type AuditRun = NonNullable<GateAuditPage["runs"]>[number]

/** The longest pause inside a run. */
export const RUN_GAP_MS = 5 * 60_000
/** The most changes in one part of a run: what one request can undo (its schema's `maxItems`). */
export const RUN_MOST = 200
/** How many changes are read back to find where a run starts. */
const MOST_READ = 1_000
/** How many of the changes of one kind that cannot be undone are named. */
const MOST_NAMED = 3

type Undo = "available" | "done" | "none"

/** One change that was made, as the page query reads it. */
type Change = { seq: number; id: string; kind: string; at: number; row: Row }
type Row = Record<string, SQLOutputValue>

export type ChangeQuery = {
  /** The changes before a log position, newest first, and those after it, oldest first. */
  before: string
  after: string
  /** What a row of either query says of undoing its change, by the page's own rule. */
  undoOf: (row: Row) => Undo
  /** What a row of either query says its change was made to. */
  titleOf: (row: Row) => string | undefined
}

const changeOf = (row: Row): Change => ({
  seq: Number(row["seq"]),
  id: String(row["target"]),
  kind: String(row["named_kind"]),
  at: Date.parse(String(row["ts"])),
  row,
})

/** `party`'s changes from the first row on, until it paused. Other parties' may lie between. */
function untilPause(
  db: DatabaseSync,
  rows: Iterable<Row>,
  party: string,
  from: number,
  most: number
): Change[] {
  const found: Change[] = []
  let last = from
  let read = 0
  for (const row of rows) {
    const change = changeOf(row)
    if (
      found.length === most ||
      read++ === MOST_READ ||
      Math.abs(change.at - last) > RUN_GAP_MS
    )
      break
    if (partyOf(db, change.id) !== party) continue
    found.push(change)
    last = change.at
  }
  return found
}

function counted(
  changes: readonly Change[]
): { kind: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const { kind } of changes) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  return [...counts].map(([kind, count]) => ({ kind, count }))
}

/**
 * Tells which run a change belongs to. One page asks for many changes of the same run, so each run
 * is worked out once.
 */
export function runFinder(
  db: DatabaseSync,
  query: ChangeQuery
): {
  runOf: (seq: number) => AuditRun | undefined
  runs: () => AuditRun[]
  /** The changes in a run it told of, by intent id, oldest first. */
  changesIn: (run: AuditRun) => string[]
} {
  const known = new Map<number, AuditRun | undefined>()
  const idsOf = new Map<AuditRun, string[]>()
  const older = db.prepare(query.before)
  const newer = db.prepare(query.after)

  function work(seq: number): void {
    const own = older.get(seq + 1)
    if (own === undefined) return
    const change = changeOf(own)
    const party = partyOf(db, change.id)
    // Parts are counted from where the run started, so that they stay the same as it goes on.
    const back = untilPause(
      db,
      older.iterate(seq),
      party,
      change.at,
      MOST_READ
    ).reverse()
    const before = back.slice(back.length - (back.length % RUN_MOST))
    const changes = [
      ...before,
      change,
      ...untilPause(
        db,
        newer.iterate(seq),
        party,
        change.at,
        RUN_MOST - before.length - 1
      ),
    ]
    const undo = new Map(
      changes.map((one) => [one.id, query.undoOf(one.row)] as const)
    )
    const as = (state: Undo) =>
      changes.filter(({ id }) => undo.get(id) === state)
    const [first] = changes
    const last = changes.at(-1)
    const run =
      first === undefined || last === undefined || changes.length < 2
        ? undefined
        : {
            id: first.id,
            party,
            from: String(first.row["ts"]),
            to: String(last.row["ts"]),
            changes: changes.length,
            kinds: counted(changes),
            undoIds: as("available")
              .map(({ id }) => id)
              .reverse(),
            undone: as("done").length,
            cannotUndo: counted(as("none")).map((one) => {
              const titles = as("none")
                .filter(({ kind }) => kind === one.kind)
                .flatMap(({ row }) => query.titleOf(row) ?? [])
              return titles.length === 0
                ? one
                : { ...one, titles: titles.slice(-MOST_NAMED).reverse() }
            }),
          }
    if (run !== undefined)
      idsOf.set(
        run,
        changes.map(({ id }) => id)
      )
    for (const one of changes) known.set(one.seq, run)
  }

  return {
    runOf: (seq) => {
      if (!known.has(seq)) work(seq)
      return known.get(seq)
    },
    runs: () => [
      ...new Set([...known.values()].filter((run) => run !== undefined)),
    ],
    changesIn: (run) => idsOf.get(run) ?? [],
  }
}
