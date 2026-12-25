import type { DatabaseSync } from "node:sqlite"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { letGo, unfinished } from "./intents"
import { atomically } from "./transaction"

// After a restore from a backup the database stands where it stood when the backup was made. What
// waited then may have run since, and nothing here says so: approving it again could send an email
// twice. So everything that waits is let go, and the sessions of that day end. The backup marks
// each copy it makes of this file (infra/backup/copy-database.ts), and a marked file is one that
// was put back.

/** The `application_id` of a copy; the live file has none. "eido" in ASCII. */
export const COPY_MARK = 0x6569646f

/** Why a proposal ended: the reason on its last history row. */
export const RESTORED_REASON = "restored"

/** Settles a database that came out of a backup. Answers how many proposals it let go. */
export function settleRestored(db: DatabaseSync): number | undefined {
  if (
    db.prepare("PRAGMA application_id").get()?.["application_id"] !== COPY_MARK
  )
    return undefined
  return atomically(db, () => {
    const gone = unfinished(db).filter((id) => letGo(db, id, RESTORED_REASON))
    db.prepare("DELETE FROM sessions").run()
    append(db, {
      actor: "gate",
      action: "control.restored",
      target: `proposals:${String(gone.length)}`,
      detailHash: payloadHash({ proposals: gone }),
    })
    db.exec("PRAGMA application_id = 0")
    return gone.length
  })
}
