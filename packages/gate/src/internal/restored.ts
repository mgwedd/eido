import type { DatabaseSync } from "node:sqlite"
import {
  addDays,
  FIRST_ZONE,
  localInstant,
  MOST_DAYS_BEFORE,
  parseSlot,
} from "@eido/schemas"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { COPY_MARK, RESTORED_ACTION, RESTORED_REASON } from "./control-db"
import { endUntold, letGo, unfinished } from "./intents"
import { atomically } from "./transaction"

// After a restore from a backup the database stands where it stood when the backup was made. What
// waited then may have run since, and nothing here says so: approving it again could send an email
// twice. So everything that waits is let go, and the sessions of that day end. The backup marks
// each copy it makes of this file (infra/backup/copy-database.ts), and a marked file is one that
// was put back. What ended before the backup is not offered again either (`endedBeforeRestore`), and
// a clearing that was under way ends where it stood (mail-sort/run.ts).

/** How long after a restore a mail that came before it may still start a run. */
const MAIL_MS = 14 * 86_400_000

/**
 * Whether a run of a routine may have been made after the backup that the database was put back
 * from, which nobody knows now: its date, or the first on which its bill can start any routine, had
 * come somewhere on earth when it was put back. The routine may have said another number of days
 * then. The slot of a mail has no date, so each counts for a while.
 */
export function mayHaveRun(db: DatabaseSync, slot: string, now: Date): boolean {
  const run = parseSlot(slot)
  const from =
    run.type === "time"
      ? run.date
      : run.type === "bill"
        ? addDays(run.due, -MOST_DAYS_BEFORE)
        : undefined
  const since =
    from === undefined
      ? new Date(now.getTime() - MAIL_MS)
      : localInstant(from, "00:00", FIRST_ZONE)
  return (
    db
      .prepare(
        `SELECT 1 FROM audit_log WHERE action = ? AND seq > coalesce(
           (SELECT seq FROM audit_log WHERE ts < ? ORDER BY seq DESC LIMIT 1), 0)`
      )
      .get(RESTORED_ACTION, since.toISOString()) !== undefined
  )
}

/** Settles a database that came out of a backup. Answers how many proposals it let go. */
export function settleRestored(db: DatabaseSync): number | undefined {
  if (
    db.prepare("PRAGMA application_id").get()?.["application_id"] !== COPY_MARK
  )
    return undefined
  const count = atomically(db, () => {
    // By the last that is known: what was still in time then may have run since.
    const last = db.prepare("SELECT MAX(ts) AS ts FROM audit_log").get()
    const then = Date.parse(String(last?.["ts"]))
    if (!Number.isNaN(then)) endUntold(db, then, () => RESTORED_REASON)
    const gone = unfinished(db).filter((id) => letGo(db, id, RESTORED_REASON))
    db.prepare("DELETE FROM sessions").run()
    append(db, {
      actor: "gate",
      action: RESTORED_ACTION,
      target: `proposals:${String(gone.length)}`,
      detailHash: payloadHash({ proposals: gone }),
    })
    db.exec("PRAGMA application_id = 0")
    return gone.length
  })
  // The mark has to leave the file itself, not only the log beside it: `openControlDb` drops the
  // log of a marked file.
  if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.["busy"] !== 0)
    throw new Error("the restored database is in use")
  return count
}
