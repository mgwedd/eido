import type { DatabaseSync } from "node:sqlite"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { COPY_MARK } from "./control-db"
import { RESTORED_ACTION, letGo, unfinished } from "./intents"
import { atomically } from "./transaction"

// After a restore from a backup the database stands where it stood when the backup was made. What
// waited then may have run since, and nothing here says so: approving it again could send an email
// twice. So everything that waits is let go, and the sessions of that day end. The backup marks
// each copy it makes of this file (infra/backup/copy-database.ts), and a marked file is one that
// was put back. What ended before the backup is not offered again either (`endedBeforeRestore`).

/** Why a proposal ended: the reason on its last history row. */
export const RESTORED_REASON = "restored"

/** Settles a database that came out of a backup. Answers how many proposals it let go. */
export function settleRestored(db: DatabaseSync): number | undefined {
  if (
    db.prepare("PRAGMA application_id").get()?.["application_id"] !== COPY_MARK
  )
    return undefined
  const count = atomically(db, () => {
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
