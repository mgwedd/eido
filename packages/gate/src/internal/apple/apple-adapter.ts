import {
  validateGateAppleCalendarList,
  validateGateAppleEventList,
  validateGateAppleReminderList,
} from "@eido/schemas"
import type {
  GateAppleCalendarList,
  GateAppleEventList,
  GateAppleReminderList,
  ValidationResult,
} from "@eido/schemas"
import { AppleError } from "./runner"
import type { AppleRunner } from "./runner"
import type { ConnectorProbe } from "../connector-connect"

/** Every read reports how many items the Helper dropped for failing its output checks. */
type Counted<T> = T & { skipped: number }

export interface AppleReads {
  listCalendars(this: void): Promise<Counted<GateAppleCalendarList>>
  listReminderLists(this: void): Promise<Counted<GateAppleCalendarList>>
  listEvents(
    this: void,
    calendarId: string,
    start: string,
    end: string
  ): Promise<Counted<GateAppleEventList>>
  listReminders(
    this: void,
    listId: string,
    completedSince: string
  ): Promise<Counted<GateAppleReminderList>>
}

/** A Helper that predates the skipped count dropped nothing silently: it failed the read instead. */
function checked<T extends { skipped?: number }>(
  result: unknown,
  validate: (value: unknown) => ValidationResult<T>
): T & { skipped: number } {
  const value = validate(result)
  if (!value.ok) throw new AppleError("unavailable")
  return { ...value.value, skipped: value.value.skipped ?? 0 }
}

export function createAppleReads(run: AppleRunner): AppleReads {
  return {
    listCalendars: async () =>
      checked(
        await run({ operation: "list_calendars", args: {} }),
        validateGateAppleCalendarList
      ),
    listReminderLists: async () =>
      checked(
        await run({ operation: "list_reminder_lists", args: {} }),
        validateGateAppleCalendarList
      ),
    listEvents: async (calendarId, start, end) =>
      checked(
        await run({
          operation: "list_events",
          args: { calendarId, start, end },
        }),
        validateGateAppleEventList
      ),
    listReminders: async (listId, completedSince) =>
      checked(
        await run({
          operation: "list_reminders",
          args: { listId, completedSince },
        }),
        validateGateAppleReminderList
      ),
  }
}

/** Explicit owner reconnect: check both EventKit grants, revealing no calendar content in logs. */
export function appleProbe(reads: AppleReads): ConnectorProbe {
  return async () => {
    try {
      await reads.listCalendars()
      await reads.listReminderLists()
      return "ok"
    } catch (error) {
      if (!(error instanceof AppleError)) return "unavailable"
      if (error.code === "permission_denied") return "auth_failed"
      // Nothing answers on the Helper's socket: its LaunchAgent is not running (#1263).
      if (error.code === "session_unavailable") return "session_unavailable"
      return "unavailable"
    }
  }
}
