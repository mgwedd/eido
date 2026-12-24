import { afterEach, expect, test, vi } from "vitest"
import {
  TODAY_EVENTS_URL,
  eventsSummary,
  formatEventTime,
  hasEnded,
  loadTodayEvents,
  orderEvents,
  unavailableMessage,
  type TodayEvent,
} from "../lib/today-events"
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
  expect(result).toEqual({ status: "ok", data: eventsReply })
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

test("all-day events come first, then timed events by start", () => {
  expect(orderEvents(eventsReply.events).map((e) => e.id)).toEqual([
    "evt-all-day",
    "evt-morning",
    "evt-afternoon",
  ])
})

test("ordering does not change the list it is given", () => {
  const input = [...eventsReply.events]
  orderEvents(input)
  expect(input.map((e) => e.id)).toEqual([
    "evt-afternoon",
    "evt-morning",
    "evt-all-day",
  ])
})

test("a timed event shows its range in the reply's zone, not the browser's", () => {
  expect(formatEventTime(event({}), "Europe/Berlin")).toBe("09:30–10:30")
  expect(formatEventTime(event({}), "America/New_York")).toBe("03:30–04:30")
})

test("midnight is 00:xx on the 24-hour clock", () => {
  expect(
    formatEventTime(
      event({
        start: "2026-10-17T22:15:00.000Z",
        end: "2026-10-17T23:00:00.000Z",
      }),
      "Europe/Berlin"
    )
  ).toBe("00:15–01:00")
})

test("an all-day event reads All day", () => {
  expect(formatEventTime(event({ allDay: true }), "Europe/Berlin")).toBe(
    "All day"
  )
})

test("an event with no length shows its start alone", () => {
  expect(
    formatEventTime(event({ end: "2026-10-18T07:30:00.000Z" }), "Europe/Berlin")
  ).toBe("09:30")
})

test("a timed event has ended once its end passes, and not before", () => {
  const e = event({})
  expect(hasEnded(e, new Date("2026-10-18T08:29:59.000Z"))).toBe(false)
  expect(hasEnded(e, new Date("2026-10-18T08:30:00.000Z"))).toBe(true)
})

test("an all-day event never counts as ended during its day", () => {
  expect(
    hasEnded(
      event({
        allDay: true,
        start: "2026-10-17T22:00:00.000Z",
        end: "2026-10-18T10:00:00.000Z",
      }),
      new Date("2026-10-18T12:00:00.000Z")
    )
  ).toBe(false)
})

test("the summary pluralises", () => {
  expect(eventsSummary(1)).toBe("1 event today")
  expect(eventsSummary(3)).toBe("3 events today")
})

test("a day the calendar sync has not read is not called an empty day", () => {
  expect(unavailableMessage("not_synced")).toBe(
    "Eido hasn't read this day from Apple Calendar."
  )
})
