import { afterEach, describe, expect, test, vi } from "vitest"
import {
  TODAY_EVENTS_URL,
  clockTime,
  dayIn,
  eventTimes,
  eventTitle,
  eventsSummary,
  loadTodayEvents,
  longDateOf,
  ownerClock,
  proposedOn,
  splitEvents,
  unavailableMessage,
  weekdayOf,
  type TodayEvent,
} from "../lib/today-events"
import { pendingIntents } from "./fixtures/today"
import { eventsReply } from "./fixtures/today-events"

afterEach(() => vi.unstubAllGlobals())

const event = (over: Partial<TodayEvent>): TodayEvent => ({
  id: "evt",
  title: "Lorem ipsum",
  start: "2026-10-18T07:30:00.000Z",
  end: "2026-10-18T08:30:00.000Z",
  allDay: false,
  ...over,
})

function stubReply(reply: () => Promise<Response>) {
  const fetchMock = vi.fn<typeof fetch>(reply)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

test("loads the day's events from core without caching", async () => {
  const fetchMock = stubReply(() => Promise.resolve(Response.json(eventsReply)))
  const signal = new AbortController().signal
  const result = await loadTodayEvents(signal)
  expect(result).toEqual({ status: "ready", data: eventsReply })
  expect(fetchMock).toHaveBeenCalledWith(
    TODAY_EVENTS_URL,
    expect.objectContaining({ cache: "no-store", signal })
  )
  expect(TODAY_EVENTS_URL).toBe("/api/core/today/events")
})

test("a 401 is reported as signed out, not as an error", async () => {
  stubReply(() => Promise.resolve(new Response(null, { status: 401 })))
  expect(await loadTodayEvents(new AbortController().signal)).toEqual({
    status: "unauthenticated",
  })
})

test("a failing status is an error", async () => {
  stubReply(() => Promise.resolve(new Response(null, { status: 503 })))
  expect(await loadTodayEvents(new AbortController().signal)).toEqual({
    status: "error",
  })
})

test("a network failure is an error", async () => {
  stubReply(() => Promise.reject(new TypeError("network")))
  expect(await loadTodayEvents(new AbortController().signal)).toEqual({
    status: "error",
  })
})

test("a reply that is not the schema is an error", async () => {
  stubReply(() =>
    Promise.resolve(Response.json({ ...eventsReply, events: [{ id: 1 }] }))
  )
  expect(await loadTodayEvents(new AbortController().signal)).toEqual({
    status: "error",
  })
})

test("a time zone this runtime does not know is an error, not a crash while rendering", async () => {
  stubReply(() =>
    Promise.resolve(Response.json({ ...eventsReply, timezone: "Not/AZone" }))
  )
  expect(await loadTodayEvents(new AbortController().signal)).toEqual({
    status: "error",
  })
})

const BERLIN = { timeZone: "Europe/Berlin", date: "2026-10-18" }
const span = (start: string, end: string) => ({
  start: Date.parse(start),
  end: Date.parse(end),
})

test("an event's times are in the owner's zone, not the browser's", () => {
  const morning = span("2026-10-18T07:30:00.000Z", "2026-10-18T10:15:00.000Z")
  expect(eventTimes(morning, BERLIN)).toEqual({
    short: "9:30",
    range: "9:30–12:15",
    spoken: "9:30 AM to 12:15 PM",
  })
  expect(
    eventTimes(morning, { ...BERLIN, timeZone: "America/New_York" }).spoken
  ).toBe("3:30 AM to 6:15 AM")
})

test("an event with no length has its start alone", () => {
  expect(
    eventTimes(
      span("2026-10-18T07:30:00.000Z", "2026-10-18T07:30:00.000Z"),
      BERLIN
    )
  ).toEqual({ short: "9:30", range: "9:30", spoken: "9:30 AM" })
})

test("an event from the day before says until when it runs", () => {
  expect(
    eventTimes(
      span("2026-10-17T20:00:00.000Z", "2026-10-17T23:00:00.000Z"),
      BERLIN
    )
  ).toEqual({
    short: "until 1:00",
    range: "until 1:00",
    spoken: "until 1:00 AM",
  })
})

test("an event that ends on another day says which", () => {
  expect(
    eventTimes(
      span("2026-10-18T20:00:00.000Z", "2026-10-18T23:00:00.000Z"),
      BERLIN
    )
  ).toEqual({
    short: "10:00",
    range: "10:00–1:00",
    spoken: "10:00 PM to 1:00 AM Monday",
  })
})

test("an event that covers the day counts as all day, with or without the mark", () => {
  const marked = event({ id: "marked", allDay: true })
  const spanning = event({
    id: "spanning",
    start: "2026-10-17T10:00:00.000Z",
    end: "2026-10-19T10:00:00.000Z",
  })
  const night = event({ id: "night", start: "2026-10-17T20:00:00.000Z" })
  const timed = event({ id: "timed" })
  const { allDay, timed: rest } = splitEvents(
    [timed, marked, night, spanning],
    BERLIN
  )
  expect(allDay.map(({ id }) => id)).toEqual(["marked", "spanning"])
  expect(rest.map(({ id }) => id)).toEqual(["timed", "night"])
})

test("the day is the owner's: their profile's zone, or this device's without one", () => {
  // 23:30 in Berlin, which is still the 17th in New York.
  const now = new Date("2026-10-17T21:30:00.000Z")
  expect(
    ownerClock({ timezone: "America/New_York", date: "2026-10-17" }, now)
  ).toEqual({ timeZone: "America/New_York", date: "2026-10-17" })
  const device = new Intl.DateTimeFormat().resolvedOptions().timeZone
  expect(ownerClock({ timezone: "Etc/UTC", date: "2001-01-01" }, now)).toEqual({
    timeZone: device,
    date: dayIn(now, device),
  })
})

test("a moment has a date and a time by its zone", () => {
  const late = new Date("2026-10-17T22:15:00.000Z")
  expect(dayIn(late, "Europe/Berlin")).toBe("2026-10-18")
  expect(dayIn(late, "America/New_York")).toBe("2026-10-17")
  expect(clockTime(late, "Europe/Berlin")).toBe("12:15 AM")
})

test("a date is named as written, whatever zone this device is in", () => {
  expect(weekdayOf("2026-10-18")).toBe("Sunday")
  expect(longDateOf("2026-12-24")).toBe("Thursday, December 24")
})

test("an event with no title says so", () => {
  expect(eventTitle("")).toBe("Untitled event")
  expect(eventTitle("Lorem")).toBe("Lorem")
})

test("the summary pluralises", () => {
  expect(eventsSummary(1)).toBe("1 event today")
  expect(eventsSummary(3)).toBe("3 events today")
})

describe("proposedOn", () => {
  const proposal = (start: string, end: string, allDay = false) => ({
    ...pendingIntents[0],
    kind: "apple.event_create",
    title: "Lorem",
    event: { start, end, allDay },
  })
  const on = (start: string, end: string, allDay?: boolean) =>
    proposedOn([proposal(start, end, allDay)], BERLIN).length === 1

  test("names the approval it waits for, and leaves other proposals out", () => {
    const [mail] = pendingIntents
    expect(
      proposedOn(
        [
          mail,
          proposal("2026-10-18T09:00:00.000Z", "2026-10-18T10:00:00.000Z"),
          {
            ...mail,
            id: "untitled",
            kind: "calendar.create",
            event: {
              start: "2026-10-18T09:00:00.000Z",
              end: "2026-10-18T10:00:00.000Z",
              allDay: false,
            },
          },
        ],
        BERLIN
      ).map(({ intentId, title }) => [intentId, title])
    ).toEqual([
      ["intent-new", "Lorem"],
      ["untitled", "Calendar · Send invitation"],
    ])
  })

  test.each([
    // Berlin is two hours ahead of UTC on this day.
    [
      "begins after midnight",
      "2026-10-17T22:00:00Z",
      "2026-10-17T23:00:00Z",
      true,
    ],
    ["ends at midnight", "2026-10-17T21:00:00Z", "2026-10-17T22:00:00Z", false],
    [
      "runs past midnight into it",
      "2026-10-17T21:00:00Z",
      "2026-10-17T22:30:00Z",
      true,
    ],
    ["is the day after", "2026-10-18T22:00:00Z", "2026-10-18T23:00:00Z", false],
    ["has no length", "2026-10-18T09:00:00Z", "2026-10-18T09:00:00Z", true],
  ])("a timed one that %s", (_, start, end, expected) => {
    expect(on(start, end)).toBe(expected)
  })

  test.each([
    ["for the day", "2026-10-18", "2026-10-19", true],
    ["over several days", "2026-10-16", "2026-10-20", true],
    ["that ends as the day begins", "2026-10-17", "2026-10-18", false],
    ["with the same first and last date", "2026-10-18", "2026-10-18", true],
  ])("an all-day one %s", (_, first, last, expected) => {
    expect(on(`${first}T00:00:00-06:00`, `${last}T00:00:00-06:00`, true)).toBe(
      expected
    )
  })
})

test("a day the calendar sync has not read is not called an empty day", () => {
  expect(unavailableMessage("not_synced")).toBe(
    "Eido hasn't read this day from Apple Calendar."
  )
})
