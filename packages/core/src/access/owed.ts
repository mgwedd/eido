import type { DatabaseSync } from "node:sqlite"
import type { AccessArea } from "@eido/schemas"
import { sentPassPending } from "../connectors/mail/sent"
import { owedThreads } from "../prepared/thread"
import { sourcesOf } from "./areas"
import type { UnitRef } from "./units"

/**
 * Where the mails and texts are that somebody waits for the owner's reply to, one for each thread or
 * conversation: those due soon first, then the newest. They are the replies the Mail page prepares.
 */
export function owedPlaces(
  db: DatabaseSync,
  area: AccessArea,
  since: Date,
  now: Date
): UnitRef[] {
  // Until the sent mail is in, an answered thread still looks owed.
  if (area === "email" && sentPassPending(db)) return []
  const sources = sourcesOf(area)
  const recent = db.prepare(
    "SELECT 1 FROM document_text WHERE sha256 = ? AND occurred_at >= ?"
  )
  return owedThreads(db, now)
    .filter(
      ({ key, anchorSha256 }) =>
        sources.includes(key.source) &&
        recent.get(anchorSha256, since.toISOString()) !== undefined
    )
    .map(({ anchorSha256 }) => ({ kind: "document", sha256: anchorSha256 }))
}
