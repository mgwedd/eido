import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError, CoreApiTodayEvents } from "@eido/schemas"
import { validateCoreApiTodayEvents } from "@eido/schemas"
import type {
  GateAppleCalendarList,
  GateAppleEventList,
  GateConnectorHealth,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { indexEvents } from "../context/context.test-support"
import type { EventSpec } from "../context/context.test-support"
import { syncAppleCalendars } from "../connectors/apple-calendar/sync"
import { MISSING_RUNS_BEFORE_RETIRE } from "../connectors/apple-calendar/unread"
import { ledgerFixture } from "../ledger/ledger.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import type { ProfileStore } from "../profile/store"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

// Synthetic calendars and events only: ids, titles and times are invented.

let fixture: LedgerFixture
let db: DatabaseSync
let profile: ProfileStore
let handle: ApiHandler
let now = new Date("2030-03-01T12:00:00.000Z")

beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
  now = new Date("2030-03-01T12:00:00.000Z")
  handle = createApiHandler({
    profile,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    documents: { db },
    now: () => now,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const index = (specs: EventSpec[]): void =>
  indexEvents(db, specs, fixture.company.id)

const request = (method = "GET", query = ""): Promise<Response> =>
  handle(
    new Request(`http://core.test/api/core/today/events${query}`, { method })
  )

async function today(query = ""): Promise<CoreApiTodayEvents> {
  const response = await request("GET", query)
  expect(response.status).toBe(200)
  const checked = validateCoreApiTodayEvents(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const ids = (body: CoreApiTodayEvents): string[] =>
  body.events.map((event) => event.id)

const at = (time: string, day = "2030-03-01"): string =>
  `${day}T${time}:00.000Z`

function timed(
  uid: string,
  start: string,
  end: string,
  extra: Partial<EventSpec> = {}
): EventSpec {
  return { uid, title: `Event ${uid}`, start, end, ...extra }
}

describe("GET /today/events", () => {
  test("lists the day's events with their fields, earliest start first", async () => {
    index([
      timed("late", at("15:00"), at("16:00"), { title: "Dentist" }),
      timed("early", at("08:00"), at("08:30"), { title: "Standup" }),
      timed("next-day", at("08:00", "2030-03-02"), at("09:00", "2030-03-02")),
    ])
    expect(await today()).toEqual({
      timezone: "Etc/UTC",
      date: "2030-03-01",
      appleCalendarAvailable: true,
      events: [
        {
          id: "early",
          title: "Standup",
          start: at("08:00"),
          end: at("08:30"),
          allDay: false,
        },
        {
          id: "late",
          title: "Dentist",
          start: at("15:00"),
          end: at("16:00"),
          allDay: false,
        },
      ],
    })
  })

  test("a day without events is an empty list, not an error", async () => {
    expect((await today()).events).toEqual([])
  })

  test("the day is the owner's local day, not the UTC day", async () => {
    await profile.updateProfile({
      displayName: "Example Owner",
      timezone: "Pacific/Auckland",
    })
    // 23:30 UTC on 1 March is 12:30 on 2 March in Auckland (UTC+13).
    now = new Date("2030-03-01T23:30:00.000Z")
    index([
      timed("auckland-today", at("12:00"), at("13:00")),
      timed(
        "auckland-tomorrow",
        at("12:00", "2030-03-02"),
        at("13:00", "2030-03-02")
      ),
      timed("auckland-yesterday", at("08:00"), at("09:00")),
    ])
    const body = await today()
    expect(body.timezone).toBe("Pacific/Auckland")
    expect(body.date).toBe("2030-03-02")
    expect(ids(body)).toEqual(["auckland-today"])
  })

  test("on a 23-hour day the hour that does not exist belongs to neither neighbour", async () => {
    await profile.updateProfile({
      displayName: "Example Owner",
      timezone: "Europe/Berlin",
    })
    // Berlin skips from 02:00 to 03:00 on 31 March 2030: the local day is 23:00Z to 22:00Z.
    now = new Date("2030-03-31T10:00:00.000Z")
    index([
      timed("before", "2030-03-30T22:30:00.000Z", "2030-03-30T22:45:00.000Z"),
      timed("first", "2030-03-30T23:00:00.000Z", "2030-03-30T23:30:00.000Z"),
      timed("last", "2030-03-31T21:30:00.000Z", "2030-03-31T21:45:00.000Z"),
      timed("after", "2030-03-31T22:00:00.000Z", "2030-03-31T22:30:00.000Z"),
    ])
    expect(ids(await today())).toEqual(["first", "last"])
  })

  test("an all-day event is flagged and listed for each day it covers", async () => {
    index([
      timed("birthday", at("00:00"), at("00:00", "2030-03-02"), {
        allDay: true,
      }),
      timed("trip", at("00:00", "2030-02-27"), at("00:00", "2030-03-03"), {
        allDay: true,
      }),
      timed("tomorrow", at("00:00", "2030-03-02"), at("00:00", "2030-03-03"), {
        allDay: true,
      }),
    ])
    const body = await today()
    expect(body.events.map((e) => [e.id, e.allDay])).toEqual([
      ["trip", true],
      ["birthday", true],
    ])
  })

  test("an all-day event is on its own day while the owner is in another zone than the Mac", async () => {
    await profile.updateProfile({
      displayName: "Example Owner",
      timezone: "Pacific/Honolulu",
    })
    // 2 PM on 1 March in Honolulu. The Mac wrote its own midnights, five hours before Honolulu's.
    now = new Date("2030-03-02T00:00:00.000Z")
    const day = (uid: string, start: string, end: string) =>
      timed(uid, `${start}T00:00:00-05:00`, `${end}T00:00:00-05:00`, {
        allDay: true,
      })
    index([
      day("yesterday", "2030-02-28", "2030-03-01"),
      day("today", "2030-03-01", "2030-03-02"),
      day("no-length", "2030-03-01", "2030-03-01"),
      day("tomorrow", "2030-03-02", "2030-03-03"),
      day("trip", "2030-02-27", "2030-03-04"),
    ])
    expect(ids(await today()).sort()).toEqual(["no-length", "today", "trip"])
  })

  test("a timed event that spans midnight is listed on both days", async () => {
    index([
      timed(
        "overnight",
        "2030-02-28T22:00:00.000Z",
        "2030-03-01T02:00:00.000Z"
      ),
    ])
    expect(ids(await today())).toEqual(["overnight"])
  })

  test("an event that ends exactly when the day starts, or starts when it ends, is not listed", async () => {
    index([
      timed("ends-at-midnight", "2030-02-28T23:00:00.000Z", at("00:00")),
      timed(
        "starts-at-midnight",
        at("00:00", "2030-03-02"),
        at("01:00", "2030-03-02")
      ),
    ])
    expect(ids(await today())).toEqual([])
  })

  test("an event with no length is listed when it starts within the day", async () => {
    index([
      timed("reminder", at("00:00"), at("00:00")),
      timed("other-day", at("00:00", "2030-03-02"), at("00:00", "2030-03-02")),
    ])
    expect(ids(await today())).toEqual(["reminder"])
  })

  test("an event that was edited is listed once, as its current version", async () => {
    index([
      timed("moved", at("08:00"), at("09:00"), {
        title: "Old title",
        retired: true,
      }),
      timed("moved", at("10:00"), at("11:00"), { title: "New title" }),
    ])
    const body = await today()
    expect(body.events.map((e) => [e.id, e.title, e.start])).toEqual([
      ["moved", "New title", at("10:00")],
    ])
  })

  test("a retired event and an event from another calendar source are not listed", async () => {
    index([
      timed("kept", at("09:00"), at("10:00")),
      timed("cancelled", at("11:00"), at("12:00"), { retired: true }),
      timed("invitation", at("13:00"), at("14:00"), {
        source: "proton-calendar",
      }),
    ])
    expect(ids(await today())).toEqual(["kept"])
  })

  test("a title is whitespace-collapsed and cut at 200 characters", async () => {
    index([
      timed("long", at("09:00"), at("10:00"), {
        title: `  ${"a".repeat(250)}\n`,
      }),
      timed("spaced", at("11:00"), at("12:00"), {
        title: "Lunch \n  with   friends",
      }),
    ])
    const body = await today()
    expect(body.events.map((e) => e.title)).toEqual([
      "a".repeat(200),
      "Lunch with friends",
    ])
  })

  test("a day lists at most 200 events", async () => {
    index(
      Array.from({ length: 201 }, (_, i) =>
        timed(`e${String(i).padStart(3, "0")}`, at("08:00"), at("09:00"))
      )
    )
    const body = await today()
    expect(body.events).toHaveLength(200)
    expect(body.events.at(-1)?.id).toBe("e199")
  })

  test("a method other than GET is refused", async () => {
    const response = await request("POST")
    const body = (await response.json()) as CoreApiError
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
    expect(body.error.code).toBe("method_not_allowed")
  })

  test("serving the day writes no event title to any log", async () => {
    const written: string[] = []
    const capture = (...args: unknown[]): void => {
      written.push(args.map(String).join(" "))
    }
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(capture)
    }
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    index([
      timed("secret", at("09:00"), at("10:00"), {
        title: "Lorem private appointment",
      }),
    ])
    expect((await today()).events).toHaveLength(1)
    expect(written.filter((line) => line.includes("Lorem private"))).toEqual([])
  })
})

describe("GET /today/events?day=", () => {
  test("lists the named day's events, not today's, and answers with that date", async () => {
    index([
      timed("today", at("09:00"), at("10:00")),
      timed("asked", at("09:00", "2030-03-20"), at("10:00", "2030-03-20")),
      timed("after", at("00:00", "2030-03-21"), at("01:00", "2030-03-21")),
    ])
    const body = await today("?day=2030-03-20")
    expect(body.date).toBe("2030-03-20")
    expect(ids(body)).toEqual(["asked"])
  })

  test("the named day is a day in the owner's time zone", async () => {
    await profile.updateProfile({
      displayName: "Example Owner",
      timezone: "Pacific/Auckland",
    })
    // Auckland is at UTC+13 on 10 March 2030: the day is 11:00Z on the 9th to 11:00Z on the 10th.
    index([
      timed("before", at("10:30", "2030-03-09"), at("10:45", "2030-03-09")),
      timed("first", at("11:00", "2030-03-09"), at("11:30", "2030-03-09")),
      timed("last", at("10:30", "2030-03-10"), at("10:45", "2030-03-10")),
      timed("after", at("11:00", "2030-03-10"), at("11:30", "2030-03-10")),
    ])
    const body = await today("?day=2030-03-10")
    expect(body).toMatchObject({
      timezone: "Pacific/Auckland",
      date: "2030-03-10",
    })
    expect(ids(body)).toEqual(["first", "last"])
  })

  test.each([
    // Berlin's local day of 31 March 2030 is 23 hours: 23:00Z to 22:00Z.
    {
      day: "2030-03-31",
      first: "2030-03-30T23:00:00.000Z",
      last: "2030-03-31T21:59:00.000Z",
      after: "2030-03-31T22:00:00.000Z",
    },
    // Its local day of 27 October 2030 is 25 hours: 22:00Z to 23:00Z.
    {
      day: "2030-10-27",
      first: "2030-10-26T22:00:00.000Z",
      last: "2030-10-27T22:59:00.000Z",
      after: "2030-10-27T23:00:00.000Z",
    },
  ])(
    "the clock-change day $day keeps its own length",
    async ({ day, first, last, after }) => {
      await profile.updateProfile({
        displayName: "Example Owner",
        timezone: "Europe/Berlin",
      })
      index([
        timed("first", first, first),
        timed("last", last, last),
        timed("after", after, after),
      ])
      expect(ids(await today(`?day=${day}`))).toEqual(["first", "last"])
    }
  )

  test.each([
    ["empty", "?day="],
    ["not a date", "?day=tomorrow"],
    ["a date that does not exist", "?day=2030-02-30"],
    ["a date without leading zeros", "?day=2030-3-1"],
    ["a date with a time", "?day=2030-03-01T00:00:00Z"],
    ["a date with a space around it", "?day=%202030-03-01"],
    ["given twice", "?day=2030-03-01&day=2030-03-02"],
  ])("a day that is %s is refused", async (_name, query) => {
    const response = await request("GET", query)
    const body = (await response.json()) as CoreApiError
    expect(response.status).toBe(422)
    expect(body.error).toMatchObject({
      code: "invalid",
      fields: [
        { field: "day", message: "must be one date, written YYYY-MM-DD" },
      ],
    })
  })

  // 366 days before and after 1 March 2030.
  test.each(["2029-02-28", "2031-03-02"])(
    "%s, 366 days from today, is answered",
    async (day) => {
      expect((await today(`?day=${day}`)).date).toBe(day)
    }
  )

  test.each(["2029-02-27", "2031-03-03"])(
    "%s, further from today than that, is refused",
    async (day) => {
      const response = await request("GET", `?day=${day}`)
      const body = (await response.json()) as CoreApiError
      expect(response.status).toBe(422)
      expect(body.error.fields).toEqual([
        { field: "day", message: "must be within 366 days of today" },
      ])
    }
  )

  test("the range is counted from the owner's local date", async () => {
    await profile.updateProfile({
      displayName: "Example Owner",
      timezone: "Pacific/Auckland",
    })
    // 2 March 2030 in Auckland, 1 March in UTC.
    now = new Date("2030-03-01T23:30:00.000Z")
    expect((await today("?day=2031-03-03")).date).toBe("2031-03-03")
    expect((await request("GET", "?day=2029-02-28")).status).toBe(422)
  })

  describe("with ?timezone=", () => {
    const AUCKLAND = "timezone=Pacific%2FAuckland"

    test("the day is a day in the named zone, which the answer names", async () => {
      // Auckland is at UTC+13 on 10 March 2030: the day is 11:00Z on the 9th to 11:00Z on the 10th.
      index([
        timed("before", at("10:30", "2030-03-09"), at("10:45", "2030-03-09")),
        timed("first", at("11:00", "2030-03-09"), at("11:30", "2030-03-09")),
        timed("last", at("10:30", "2030-03-10"), at("10:45", "2030-03-10")),
        timed("after", at("11:00", "2030-03-10"), at("11:30", "2030-03-10")),
      ])
      const body = await today(`?${AUCKLAND}&day=2030-03-10`)
      expect(body).toMatchObject({
        timezone: "Pacific/Auckland",
        date: "2030-03-10",
      })
      expect(ids(body)).toEqual(["first", "last"])
    })

    test("the range is counted from the date it is there", async () => {
      // 2 March 2030 in Auckland, 1 March in the owner's UTC.
      now = new Date("2030-03-01T23:30:00.000Z")
      expect((await today(`?${AUCKLAND}&day=2031-03-03`)).date).toBe(
        "2031-03-03"
      )
      expect((await request("GET", `?${AUCKLAND}&day=2029-02-28`)).status).toBe(
        422
      )
    })

    test("an all-day event is on the dates it is written with", async () => {
      const trip = (uid: string, first: string, after: string) =>
        timed(uid, `${first}T00:00:00-10:00`, `${after}T00:00:00-10:00`, {
          allDay: true,
        })
      index([
        trip("day-before", "2030-03-09", "2030-03-10"),
        trip("that-day", "2030-03-10", "2030-03-11"),
        trip("days-around", "2030-03-08", "2030-03-12"),
        trip("day-after", "2030-03-11", "2030-03-12"),
      ])
      expect(ids(await today(`?${AUCKLAND}&day=2030-03-10`)).sort()).toEqual([
        "days-around",
        "that-day",
      ])
    })

    test("without a day it changes nothing", async () => {
      expect(await today(`?${AUCKLAND}`)).toEqual(await today())
    })

    test.each([
      ["empty", "timezone="],
      ["not a zone", "timezone=Mars%2FOlympus"],
      ["an offset", "timezone=%2B13:00"],
      ["given twice", `${AUCKLAND}&timezone=Etc%2FUTC`],
    ])("a zone that is %s is refused", async (_name, query) => {
      const response = await request("GET", `?day=2030-03-10&${query}`)
      const body = (await response.json()) as CoreApiError
      expect(response.status).toBe(422)
      expect(body.error).toMatchObject({
        code: "invalid",
        fields: [{ field: "timezone", message: "must be one IANA time zone" }],
      })
    })
  })
})

describe("GET /today/events availability", () => {
  type Health = GateConnectorHealth["connectors"]

  const withHealth = (connectorHealth: () => Promise<Health>): ApiHandler =>
    createApiHandler({
      profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
      documents: { db },
      now: () => now,
      connectorHealth,
    })

  const todayFrom = async (
    handler: ApiHandler
  ): Promise<CoreApiTodayEvents> => {
    const response = await handler(
      new Request("http://core.test/api/core/today/events")
    )
    expect(response.status).toBe(200)
    const checked = validateCoreApiTodayEvents(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }

  const apple = (
    health: "healthy" | "degraded" | "open",
    extra: Partial<Health[number]> = {}
  ): Health[number] => ({
    name: "apple-eventkit",
    health,
    consecutiveFailures: health === "healthy" ? 0 : 3,
    ...extra,
  })

  test("is true when the gate reports the Apple Calendar connector healthy", async () => {
    const body = await todayFrom(
      withHealth(() => Promise.resolve([apple("healthy")]))
    )
    expect(body.appleCalendarAvailable).toBe(true)
  })

  test("a refused read (connector disabled with auth_failed) is access_refused", async () => {
    const body = await todayFrom(
      withHealth(() =>
        Promise.resolve([apple("open", { lastError: "auth_failed" })])
      )
    )
    expect(body).toMatchObject({
      appleCalendarAvailable: false,
      unavailableCause: "access_refused",
    })
  })

  test.each(["degraded", "open"] as const)(
    "a %s connector that did not refuse access carries that health as the cause",
    async (health) => {
      const body = await todayFrom(
        withHealth(() =>
          Promise.resolve([apple(health, { lastError: "unavailable" })])
        )
      )
      expect(body).toMatchObject({
        appleCalendarAvailable: false,
        unavailableCause: health,
      })
    }
  )

  test("a degraded connector with no last error is degraded, not access_refused", async () => {
    const body = await todayFrom(
      withHealth(() => Promise.resolve([apple("degraded")]))
    )
    expect(body).toMatchObject({ unavailableCause: "degraded" })
  })

  test("an available calendar carries no cause", async () => {
    const body = await todayFrom(
      withHealth(() => Promise.resolve([apple("healthy")]))
    )
    expect(body).not.toHaveProperty("unavailableCause")
  })

  test("is true while the owner is logged out, which has its own notice", async () => {
    const body = await todayFrom(
      withHealth(() =>
        Promise.resolve([
          apple("healthy", { unavailable: "session_unavailable" }),
        ])
      )
    )
    expect(body.appleCalendarAvailable).toBe(true)
  })

  test("ignores the health of other connectors", async () => {
    const body = await todayFrom(
      withHealth(() =>
        Promise.resolve([
          { name: "gmail", health: "open", consecutiveFailures: 5 },
        ])
      )
    )
    expect(body.appleCalendarAvailable).toBe(true)
  })

  test("is true when core has no connector health to ask", async () => {
    expect((await today()).appleCalendarAvailable).toBe(true)
  })

  test("still lists the events when the gate cannot report health, and logs nothing", async () => {
    const written: string[] = []
    const capture = (...args: unknown[]): void => {
      written.push(args.map(String).join(" "))
    }
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(capture)
    }
    index([timed("kept", at("09:00"), at("10:00"))])
    const body = await todayFrom(
      withHealth(() =>
        Promise.reject(new Error("gate down while reading Lorem calendar name"))
      )
    )
    expect(body.appleCalendarAvailable).toBe(true)
    expect(ids(body)).toEqual(["kept"])
    expect(written).toEqual([])
  })

  test("an unavailable calendar still lists the events core already indexed", async () => {
    index([timed("kept", at("09:00"), at("10:00"))])
    const body = await todayFrom(
      withHealth(() =>
        Promise.resolve([apple("open", { lastError: "auth_failed" })])
      )
    )
    expect(body.appleCalendarAvailable).toBe(false)
    expect(ids(body)).toEqual(["kept"])
  })
})

describe("GET /today/events after a calendar sync", () => {
  const CALENDARS: GateAppleCalendarList = {
    calendars: [
      { id: "cal-a", title: "Lorem calendar", writable: true },
      { id: "cal-b", title: "Ipsum calendar", writable: true },
    ],
  }
  const eventOf = (
    id: string,
    calendarId: string
  ): GateAppleEventList["events"][number] => ({
    id,
    calendarId,
    title: `Title ${id}`,
    start: "2030-03-01T09:00:00Z",
    end: "2030-03-01T10:00:00Z",
    allDay: false,
    location: "",
    notes: "",
    modifiedAt: "2030-02-28T10:00:00Z",
    hasAttendees: false,
    recurring: false,
  })

  function sync(
    selection: Parameters<typeof syncAppleCalendars>[0]["selection"],
    listed: GateAppleCalendarList = CALENDARS,
    failing?: string
  ): Promise<unknown> {
    return syncAppleCalendars({
      db,
      client: {
        listCalendars: () => Promise.resolve(listed),
        listEvents: ({ calendarId }) =>
          calendarId === failing
            ? Promise.reject(new Error("read failed"))
            : Promise.resolve({
                events:
                  calendarId === "cal-a"
                    ? [eventOf("a-1", "cal-a")]
                    : [eventOf("b-1", "cal-b")],
              }),
      },
      entities: {
        entityForAccount: () => Promise.resolve(null),
        getDefaultEntityId: () => Promise.resolve(fixture.company.id),
      },
      selection,
      now: () => now,
    })
  }

  test("events of every synced calendar are listed", async () => {
    await sync({ kind: "all" })
    expect(ids(await today())).toEqual(["a-1", "b-1"])
  })

  // The sync at noon on 1 March reads 14 days back and 180 ahead: noon on 15 February to noon on
  // 28 August. The first and last whole days in it are 16 February and 27 August.
  test.each(["2030-02-16", "2030-03-20", "2030-08-27"])(
    "%s, a synced day without events, is an empty day",
    async (day) => {
      await sync({ kind: "all" })
      expect(await today(`?day=${day}`)).toEqual({
        timezone: "Etc/UTC",
        date: day,
        appleCalendarAvailable: true,
        events: [],
      })
    }
  )

  test.each(["2029-06-01", "2030-02-15", "2030-08-28", "2031-01-01"])(
    "%s, a day the sync did not read in full, is not_synced",
    async (day) => {
      await sync({ kind: "all" })
      expect(await today(`?day=${day}`)).toEqual({
        timezone: "Etc/UTC",
        date: day,
        appleCalendarAvailable: false,
        unavailableCause: "not_synced",
        events: [],
      })
    }
  )

  test("a day that has left the sync window still lists the events kept from it", async () => {
    await sync({ kind: "all" })
    now = new Date("2030-04-01T12:00:00.000Z")
    await sync({ kind: "all" })
    const body = await today("?day=2030-03-01")
    expect(body).toMatchObject({ unavailableCause: "not_synced" })
    expect(ids(body)).toEqual(["a-1", "b-1"])
  })

  test("what counts is the last read that worked, not the window it would have now", async () => {
    await sync({ kind: "all" })
    now = new Date("2030-03-05T12:00:00.000Z")
    expect(await today("?day=2030-08-30")).toMatchObject({
      unavailableCause: "not_synced",
    })
    await sync({ kind: "all" })
    expect((await today("?day=2030-08-30")).appleCalendarAvailable).toBe(true)
  })

  test("one calendar whose reads fail makes the days only the others reach not_synced", async () => {
    await sync({ kind: "all" })
    now = new Date("2030-03-05T12:00:00.000Z")
    await sync({ kind: "all" }, CALENDARS, "cal-b")
    expect(await today("?day=2030-08-30")).toMatchObject({
      unavailableCause: "not_synced",
    })
    expect((await today("?day=2030-08-27")).appleCalendarAvailable).toBe(true)
  })

  test("a calendar the owner left out does not hold back the days the others cover", async () => {
    await sync({ kind: "all" })
    now = new Date("2030-03-05T12:00:00.000Z")
    await sync({ kind: "ids", ids: ["cal-a"] })
    expect((await today("?day=2030-08-30")).appleCalendarAvailable).toBe(true)
  })

  test("synced calendars that hold no events at all give empty days", async () => {
    await syncAppleCalendars({
      db,
      client: {
        listCalendars: () => Promise.resolve(CALENDARS),
        listEvents: () => Promise.resolve({ events: [] }),
      },
      entities: {
        entityForAccount: () => Promise.resolve(null),
        getDefaultEntityId: () => Promise.resolve(fixture.company.id),
      },
      selection: { kind: "all" },
      now: () => now,
    })
    expect((await today("?day=2030-03-20")).appleCalendarAvailable).toBe(true)
    expect(await today("?day=2030-08-28")).toMatchObject({
      unavailableCause: "not_synced",
    })
  })

  test("before the first sync a named day is not_synced, and today without one is unchanged", async () => {
    expect(await today("?day=2030-03-01")).toMatchObject({
      unavailableCause: "not_synced",
    })
    expect((await today()).appleCalendarAvailable).toBe(true)
  })

  test("a refused calendar is named before a day that was not synced", async () => {
    await sync({ kind: "all" })
    const handler = createApiHandler({
      profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
      documents: { db },
      now: () => now,
      connectorHealth: () =>
        Promise.resolve([
          {
            name: "apple-eventkit",
            health: "open",
            consecutiveFailures: 3,
            lastError: "auth_failed",
          },
        ]),
    })
    const response = await handler(
      new Request("http://core.test/api/core/today/events?day=2031-01-01")
    )
    expect(await response.json()).toMatchObject({
      date: "2031-01-01",
      unavailableCause: "access_refused",
    })
  })

  test("a calendar left out of the selection disappears after the next sync", async () => {
    await sync({ kind: "all" })
    await sync({ kind: "ids", ids: ["cal-a"] })
    expect(ids(await today())).toEqual(["a-1"])
  })

  test("a calendar the Helper stops listing disappears once it has been missing long enough", async () => {
    await sync({ kind: "all" })
    const [first] = CALENDARS.calendars
    if (first === undefined) throw new Error("fixture has no calendar")
    for (let run = 0; run < MISSING_RUNS_BEFORE_RETIRE; run++) {
      await sync({ kind: "all" }, { calendars: [first] })
    }
    expect(ids(await today())).toEqual(["a-1"])
  })
})
