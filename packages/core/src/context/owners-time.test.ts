import { describe, expect, test } from "vitest"
import {
  copiedSpan,
  nowLine,
  ownersNow,
  shownSpan,
  shownTime,
  todayLine,
} from "./owners-time"

describe("the owner's clock", () => {
  test.each([
    // 8:30 PM on Christmas Eve in New York is already the 25th in UTC.
    ["2026-12-25T01:30Z", "America/New_York", "2026-12-24 Thursday 8:30 PM"],
    ["2026-12-25T00:00Z", "Pacific/Honolulu", "2026-12-24 Thursday 2:00 PM"],
    ["2026-12-25T09:00Z", "Pacific/Honolulu", "2026-12-24 Thursday 11:00 PM"],
    // And morning in Tokyo is still the day before.
    ["2026-12-24T22:15Z", "Asia/Tokyo", "2026-12-25 Friday 7:15 AM"],
    ["2026-12-24T18:30Z", "Asia/Kolkata", "2026-12-25 Friday 12:00 AM"],
    ["2026-12-24T17:00Z", "America/New_York", "2026-12-24 Thursday 12:00 PM"],
    ["2026-11-01T05:30Z", "America/New_York", "2026-11-01 Sunday 1:30 AM"],
    ["2026-11-01T06:30Z", "America/New_York", "2026-11-01 Sunday 1:30 AM"],
    ["2027-03-14T07:00Z", "America/New_York", "2027-03-14 Sunday 3:00 AM"],
  ])("%s in %s is %s", (at, timezone, expected) => {
    const now = ownersNow(new Date(at), timezone)
    expect(`${now.date} ${now.weekday} ${now.time}`).toBe(expected)
    expect(now.timezone).toBe(timezone)
  })

  test("a prompt line gives the date, and with the time the zone", () => {
    const at = new Date("2026-12-25T01:30Z")
    expect(todayLine(at, "America/New_York")).toBe(
      "Today is Thursday, 2026-12-24."
    )
    expect(nowLine(at, "America/New_York")).toBe(
      "It is now Thursday, December 24, 2026, 8:30 PM (America/New_York)."
    )
  })
})

describe("shownTime", () => {
  test("a moment is shown on the owner's clock", () => {
    const at = "2026-12-25T01:00:00.000Z"
    expect(shownTime(at, "America/New_York")).toBe("Thu, Dec 24, 2026, 8:00 PM")
    expect(shownTime(at, "Asia/Kolkata")).toBe("Fri, Dec 25, 2026, 6:30 AM")
    expect(shownTime("2026-12-24T20:00:00-05:00", "Asia/Tokyo")).toBe(
      "Fri, Dec 25, 2026, 10:00 AM"
    )
  })

  test("a date stays that date in every zone, and what is no time stays as it is", () => {
    for (const timezone of ["Pacific/Honolulu", "Asia/Tokyo"])
      expect(shownTime("2026-12-24", timezone)).toBe("Thu, Dec 24, 2026")
    expect(shownTime("", "Asia/Tokyo")).toBe("")
    expect(shownTime("last week", "Asia/Tokyo")).toBe("last week")
  })
})

const timed = (start: string, end: string) => ({ start, end, allDay: false })

describe("shownSpan and copiedSpan", () => {
  test("an event of one evening names its day once", () => {
    const event = timed("2026-12-25T01:00:00Z", "2026-12-25T02:00:00Z")
    expect(shownSpan(event, "America/New_York")).toBe(
      "Thu, Dec 24, 2026, 8:00 PM to 9:00 PM"
    )
    expect(copiedSpan(event, "America/New_York")).toBe(
      "2026-12-24T20:00:00-05:00 to 2026-12-24T21:00:00-05:00"
    )
    expect(shownSpan(event, "Asia/Kolkata")).toBe(
      "Fri, Dec 25, 2026, 6:30 AM to 7:30 AM"
    )
  })

  test("an event across the owner's midnight names both days", () => {
    const event = timed("2026-12-25T04:00:00Z", "2026-12-25T06:00:00Z")
    expect(shownSpan(event, "America/New_York")).toBe(
      "Thu, Dec 24, 2026, 11:00 PM to Fri, Dec 25, 2026, 1:00 AM"
    )
    expect(copiedSpan(event, "America/New_York")).toBe(
      "2026-12-24T23:00:00-05:00 to 2026-12-25T01:00:00-05:00"
    )
  })

  test("an event across a clock change says on which clock each end is", () => {
    // Two hours long, from half past midnight to the second 1:30.
    expect(
      shownSpan(
        timed("2026-11-01T04:30:00Z", "2026-11-01T06:30:00Z"),
        "America/New_York"
      )
    ).toBe("Sun, Nov 1, 2026, 12:30 AM EDT to 1:30 AM EST")
    // One hour long.
    const forward = timed("2027-03-14T06:30:00Z", "2027-03-14T07:30:00Z")
    expect(shownSpan(forward, "America/New_York")).toBe(
      "Sun, Mar 14, 2027, 1:30 AM EST to 3:30 AM EDT"
    )
    expect(copiedSpan(forward, "America/New_York")).toBe(
      "2027-03-14T01:30:00-05:00 to 2027-03-14T03:30:00-04:00"
    )
  })

  test("an all-day event keeps the days it is written with, wherever the owner is", () => {
    // Written by a Mac in New York: read as moments, both ends fall on another day in Honolulu.
    const day = {
      start: "2026-12-25T00:00:00-05:00",
      end: "2026-12-26T00:00:00-05:00",
      allDay: true,
    }
    const trip = { ...day, end: "2026-12-28T00:00:00-05:00" }
    for (const timezone of [
      "Pacific/Honolulu",
      "America/New_York",
      "Etc/UTC",
    ]) {
      expect(shownSpan(day, timezone)).toBe("Fri, Dec 25, 2026")
      expect(shownSpan(trip, timezone)).toBe(
        "Fri, Dec 25, 2026 to Sun, Dec 27, 2026"
      )
      expect(copiedSpan(day, timezone)).toBe(
        "2026-12-25T00:00:00-05:00 to 2026-12-26T00:00:00-05:00"
      )
    }
  })
})
