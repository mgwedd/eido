import { LAPSE_REASONS } from "@eido/schemas"
import type { GateLapseReason, GatePendingIntentList } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import { letGoMoved } from "../conversation"
import { EIDO } from "../decisions/places"
import { apiError } from "../http"
import type { Reply } from "../http"
import {
  expireLapsed,
  lapsedIntent,
  latestOf,
  partyOf,
  renewable,
} from "../intents"
import { outdated, proposedBehind } from "../routines/behind"
import type { Clock } from "../sessions"
import { namedIn } from "./pending"
import type { PhoneState } from "./types"

// What the owner sees of a proposal whose time was up (#1476).

export const lapsedReply = (reason: GateLapseReason): Reply =>
  apiError(409, "lapsed", LAPSE_REASONS[reason])

/**
 * The reply for a proposal that has lapsed, or undefined for one the owner can still decide. A
 * waiting one is looked at now: its time, and for a reply whether its conversation moved on.
 */
export async function lapsedNow(
  state: PhoneState,
  id: string,
  now: Clock
): Promise<Reply | undefined> {
  expireLapsed(state.db, id, now().getTime())
  if (state.conversation !== undefined)
    await letGoMoved(state.db, id, state.conversation)
  const lapsed = lapsedIntent(state.db, id)
  return lapsed === undefined ? undefined : lapsedReply(lapsed.reason)
}

/** The owner changed or deleted the routine, so this is news to nobody. */
const UNLISTED: GateLapseReason = "lapsed_routine_changed"

/**
 * Whether the owner may still want to know of one that lapsed. Of what a routine proposed they do
 * not once they changed the routine, nor once a newer run of one with a time says the same, unless
 * they had put work into the old one. What a newer run made of a mail or a bill may say something
 * else.
 */
function isNews(db: DatabaseSync, id: string): boolean {
  const proposed = proposedBehind(db, id)
  const why = proposed && outdated(db, proposed)
  return (
    why === undefined ||
    (why === "newer" &&
      (proposed?.subject !== null || latestOf(db, proposed.intentId).edited))
  )
}

/** How long a lapsed proposal stays in the list, and how many of them do. */
const LISTED_MS = 3 * 86_400_000
const MAX_LISTED = 20

/** The proposals that lapsed lately and were not put up again, newest first. */
export function lapsedIntents(
  db: DatabaseSync,
  now: number
): NonNullable<GatePendingIntentList["lapsed"]> {
  return db
    .prepare(
      `SELECT i.id, i.kind, i.payload_json, i.created_at FROM intents i
       JOIN intent_events e ON e.intent_id = i.id
       JOIN audit_log a ON a.seq = e.audit_seq
       WHERE i.state IN ('rejected', 'failed') AND a.ts > ?
         AND e.reason IN (${Object.keys(LAPSE_REASONS)
           .filter((reason) => reason !== UNLISTED)
           .map((reason) => `'${reason}'`)
           .join(", ")})
         AND NOT EXISTS (SELECT 1 FROM intents n WHERE n.edited_from = i.id)
       ORDER BY e.audit_seq DESC`
    )
    .all(new Date(now - LISTED_MS).toISOString())
    .filter((row) => isNews(db, String(row["id"])))
    .slice(0, MAX_LISTED)
    .flatMap((row) => {
      const id = String(row["id"])
      const kind = String(row["kind"])
      const payload = String(row["payload_json"])
      const lapsed = lapsedIntent(db, id)
      if (lapsed === undefined) return []
      return [
        {
          id,
          kind,
          ...namedIn(kind, payload),
          ...(partyOf(db, id) !== EIDO
            ? { rationaleFrom: "gate" as const }
            : {}),
          createdAt: String(row["created_at"]),
          lapsedAt: lapsed.at,
          reason: lapsed.reason,
          again: renewable(db, id, now).ok,
        },
      ]
    })
}
