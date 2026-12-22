import { expect, test } from "vitest"
import { fixture } from "../../brief/brief.test-support"
import { APPLE_CALENDAR_CONNECTOR } from "../apple-calendar/connector"
import type { AppleCalendarSelection } from "../apple-calendar/config"
import { defaultEventCalendar } from "./default-calendar"

type Fixture = Awaited<ReturnType<typeof fixture>>

const CALENDARS = [
  { id: "first", title: "First", writable: true },
  { id: "busy", title: "Busy", writable: true },
  { id: "holidays", title: "Holidays", writable: false },
]

const client = (calendars = CALENDARS) => ({
  listCalendars: () => Promise.resolve({ calendars }),
  listReminderLists: () => Promise.resolve({ calendars: [] }),
})

function addEvents(
  { db, entityId }: Fixture,
  calendar: string,
  count: number,
  live = true
) {
  for (let i = 0; i < count; i++) {
    const ref = `${calendar}-${String(live)}-${String(i)}`
    const sha256 = Buffer.from(ref).toString("hex").padEnd(64, "0").slice(0, 64)
    db.prepare(
      `INSERT INTO documents (sha256, source, source_ref, entity_id, mime, ingested_at)
       VALUES (?, ?, ?, ?, 'application/x-eido-calendar-event', '2026-11-01T00:00:00.000Z')`
    ).run(sha256, APPLE_CALENDAR_CONNECTOR, ref, entityId)
    db.prepare(
      `INSERT INTO calendar_event_facts (sha256, source, calendar_id, event_id, start_at, end_at, all_day)
       VALUES (?, ?, ?, ?, '2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', 0)`
    ).run(sha256, APPLE_CALENDAR_CONNECTOR, calendar, ref)
    if (live)
      db.prepare(
        "INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES (?, ?, ?, '2026-11-01T00:00:00.000Z')"
      ).run(APPLE_CALENDAR_CONNECTOR, ref, sha256)
  }
}

const all: AppleCalendarSelection = { kind: "all" }

async function withDb(run: (f: Fixture) => Promise<void>) {
  const f = await fixture()
  try {
    await run(f)
  } finally {
    f.db.close()
  }
}

test("picks the writable calendar with the most events still on it", () =>
  withDb(async (f) => {
    addEvents(f, "first", 1)
    addEvents(f, "first", 5, false)
    addEvents(f, "busy", 2)
    addEvents(f, "holidays", 4)
    expect(
      await defaultEventCalendar(f.db, { client: client(), selection: all })
    ).toBe("busy")
  }))

test("never picks a calendar the owner did not expose", () =>
  withDb(async (f) => {
    addEvents(f, "busy", 2)
    expect(
      await defaultEventCalendar(f.db, {
        client: client(),
        selection: { kind: "ids", ids: ["first"] },
      })
    ).toBe("first")
  }))

test("takes the first listed when none has events, and none when there is none", () =>
  withDb(async (f) => {
    expect(
      await defaultEventCalendar(f.db, { client: client(), selection: all })
    ).toBe("first")
    expect(
      await defaultEventCalendar(f.db, { client: client([]), selection: all })
    ).toBeUndefined()
  }))
