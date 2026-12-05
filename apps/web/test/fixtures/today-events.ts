// Synthetic fixtures for the Today events card. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { CoreApiTodayEvents } from "@eido/schemas"

/**
 * One local day in Europe/Berlin (UTC+2 on 2026-10-18), listed out of start order on purpose.
 * The all-day event comes last in core's reply, and the 09:30 event after the 14:00 one.
 */
const eventsReply = {
  timezone: "Europe/Berlin",
  date: "2026-10-18",
  appleCalendarAvailable: true,
  events: [
    {
      id: "evt-afternoon",
      title: "Lorem ipsum dolor",
      start: "2026-10-18T12:00:00.000Z",
      end: "2026-10-18T13:00:00.000Z",
      allDay: false,
    },
    {
      id: "evt-morning",
      title: "Sit amet consectetur",
      start: "2026-10-18T07:30:00.000Z",
      end: "2026-10-18T08:15:00.000Z",
      allDay: false,
    },
    {
      id: "evt-all-day",
      title: "Adipiscing elit",
      start: "2026-10-17T22:00:00.000Z",
      end: "2026-10-18T22:00:00.000Z",
      allDay: true,
    },
  ],
} as const satisfies CoreApiTodayEvents

const emptyEventsReply = {
  timezone: "Europe/Berlin",
  date: "2026-10-18",
  appleCalendarAvailable: true,
  events: [],
} as const satisfies CoreApiTodayEvents

/** Core reports Apple Calendar unavailable, with the cause it read from the gate's health. */
const unavailableReply = (
  unavailableCause: "access_refused" | "degraded" | "open"
) =>
  ({
    timezone: "Europe/Berlin",
    date: "2026-10-18",
    appleCalendarAvailable: false,
    unavailableCause,
    events: [],
  }) as const satisfies CoreApiTodayEvents

/** Calendar access was refused (not granted to Eido Helper). */
const refusedEventsReply = unavailableReply("access_refused")
/** Reads are failing and the connector is still retrying. */
const degradedEventsReply = unavailableReply("degraded")
/** Repeated failures opened the breaker; reads are paused. */
const openEventsReply = unavailableReply("open")

export {
  degradedEventsReply,
  emptyEventsReply,
  eventsReply,
  openEventsReply,
  refusedEventsReply,
}
