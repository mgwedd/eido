// Test support for Apple event details: marks indexed events as read by a sync that stored their
// location, notes and last-modified time. Imported by tests only.
import type { DatabaseSync } from "node:sqlite"

/** An indexed Apple event the Helper would write: no attendees, not recurring. */
export const WRITABLE = { hasAttendees: false, recurring: false } as const

/** The last-modified time `knowEventDetails` stores unless a test passes its own. */
export const MODIFIED_AT = "2026-07-01T09:00:00Z"

/**
 * Store the location, notes and last-modified time of the indexed Apple event `uid`, as the sync
 * that first reads them does (`details_known` goes from 0 to 1 and `modified_at` from NULL to a
 * value, the changes the fact row allows). `modifiedAt: null` leaves it unknown.
 */
export function knowEventDetails(
  db: DatabaseSync,
  uid: string,
  details: {
    location: string | null
    notes: string | null
    modifiedAt?: string | null
  }
): void {
  db.prepare(
    `UPDATE calendar_event_facts SET details_known = 1, location = ?, notes = ?, modified_at = ?
     WHERE source = 'apple-eventkit' AND event_id = ?`
  ).run(
    details.location,
    details.notes,
    details.modifiedAt === undefined ? MODIFIED_AT : details.modifiedAt,
    uid
  )
}
