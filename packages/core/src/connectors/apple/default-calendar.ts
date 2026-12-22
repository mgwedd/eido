import type { DatabaseSync } from "node:sqlite"
import { APPLE_CALENDAR_CONNECTOR } from "../apple-calendar/connector"
import { loadAppleTargets } from "./targets"
import type { AppleTargetsRequest } from "./targets"

/**
 * The Apple calendar an event goes on when nobody named one: of the writable calendars the owner
 * exposed, the one with the most events in the index, or the first listed when none has any.
 * Undefined when there is none, or the Helper cannot list them. The owner sees the calendar on the
 * approval card and can change it there.
 */
export async function defaultEventCalendar(
  db: DatabaseSync,
  request: Pick<AppleTargetsRequest, "client" | "selection">
): Promise<string | undefined> {
  const { calendars } = await loadAppleTargets({
    ...request,
    want: { calendars: true, reminderLists: false },
  })
  const count = db.prepare(
    `SELECT count(*) AS n FROM document_heads h
     JOIN calendar_event_facts f ON f.sha256 = h.sha256 AND f.source = h.source
     WHERE h.source = ? AND f.calendar_id = ?`
  )
  let best: { id: string; events: number } | undefined
  for (const { id } of calendars) {
    const events = Number(count.get(APPLE_CALENDAR_CONNECTOR, id)?.["n"])
    if (best === undefined || events > best.events) best = { id, events }
  }
  return best?.id
}
