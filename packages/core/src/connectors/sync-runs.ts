import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../db/write-queue"

// How far each source has been read, kept in the index so that it outlives core (#1477). A caller
// that asks what changed is told which sources are still catching up. `connector` is the gate's
// connector name everywhere here.

export interface SyncRun {
  connector: string
  /** When the source was last read to the end. A run that failed leaves it as it was. */
  syncedAt?: string
  /** False while a first read or a backfill has more to fetch. */
  caughtUp: boolean
  /** The last change when the first read ended; what that read stored is up to there. */
  firstSeq?: number
}

const put = (
  db: DatabaseSync,
  sql: string,
  ...values: (string | number)[]
): Promise<void> =>
  writeQueueFor(db).run(() => {
    db.prepare(sql).run(...values)
  })

/** A run that reads the source begins. */
export const syncBegan = (db: DatabaseSync, connector: string): Promise<void> =>
  put(
    db,
    `INSERT INTO sync_runs (connector, started_at) VALUES (?, ?)
     ON CONFLICT (connector) DO UPDATE SET started_at = excluded.started_at, off = 0`,
    connector,
    new Date().toISOString()
  )

/** The source has older items left to read: a first read, one that starts over, or a backfill. */
export const syncBehind = (
  db: DatabaseSync,
  connector: string
): Promise<void> =>
  put(
    db,
    "UPDATE sync_runs SET caught_up = 0 WHERE connector = ? AND caught_up = 1",
    connector
  )

/** The source was read to the end at `syncedAt`, now unless given. */
export function syncEnded(
  db: DatabaseSync,
  connector: string,
  { caughtUp = true, syncedAt = new Date().toISOString() } = {}
): Promise<void> {
  const whole = caughtUp ? 1 : 0
  return put(
    db,
    `INSERT INTO sync_runs (connector, started_at, synced_at, caught_up, first_seq)
     VALUES (?1, ?2, ?2, ?3,
       CASE ?3 WHEN 1 THEN (SELECT COALESCE(max(seq), 0) FROM sqlite_sequence WHERE name = 'item_changes') END)
     ON CONFLICT (connector) DO UPDATE SET
       synced_at = excluded.synced_at, caught_up = excluded.caught_up, off = 0,
       first_seq = COALESCE(first_seq, excluded.first_seq)`,
    connector,
    syncedAt,
    whole
  )
}

/** The gate has no such connector, or nothing to read in it: there is nothing to wait for. */
export const syncOff = (db: DatabaseSync, connector: string): Promise<void> =>
  put(
    db,
    "UPDATE sync_runs SET off = 1 WHERE connector = ? AND off = 0",
    connector
  )

/** Runs `sync` as one read of the source. `whole` says whether its result reached the end. */
export async function recordedSync<T>(
  db: DatabaseSync,
  connector: string,
  sync: () => Promise<T>,
  whole: (result: T) => boolean = () => true
): Promise<T> {
  await syncBegan(db, connector)
  const result = await sync()
  if (whole(result)) await syncEnded(db, connector)
  return result
}

/**
 * For each source that was ever read, also one that is off now, the last change when its first read
 * ended; undefined while that goes on.
 */
export const firstReads = (
  db: DatabaseSync
): { connector: string; firstSeq?: number }[] =>
  db
    .prepare("SELECT connector, first_seq FROM sync_runs")
    .all()
    .map((row) => ({
      connector: String(row["connector"]),
      ...(row["first_seq"] === null
        ? {}
        : { firstSeq: Number(row["first_seq"]) }),
    }))

/** The sources that have been read at least in part and are not off. */
export function syncRuns(db: DatabaseSync): SyncRun[] {
  return db
    .prepare(
      "SELECT connector, synced_at, caught_up, first_seq FROM sync_runs WHERE off = 0 ORDER BY connector"
    )
    .all()
    .map((row) => ({
      connector: String(row["connector"]),
      ...(row["synced_at"] === null
        ? {}
        : { syncedAt: String(row["synced_at"]) }),
      caughtUp: row["caught_up"] === 1,
      ...(row["first_seq"] === null
        ? {}
        : { firstSeq: Number(row["first_seq"]) }),
    }))
}
