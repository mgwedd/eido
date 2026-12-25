import { describe, expect, test } from "vitest"
import {
  addDays,
  daysBetween,
  localDateTime,
  localParts,
  momentAt,
  parseTime,
} from "./local-time"

describe("local time", () => {
  test("reads the local date and minutes in the timezone, across midnight", () => {
    const at = new Date("2026-11-02T23:30:00.000Z")
    expect(localParts(at, "Europe/Zurich")).toEqual({
      date: "2026-11-03",
      minutes: 30,
    })
    expect(localParts(at, "America/New_York")).toEqual({
      date: "2026-11-02",
      minutes: 18 * 60 + 30,
    })
  })

  test("follows daylight saving time", () => {
    expect(
      localParts(new Date("2026-07-01T05:00:00.000Z"), "Europe/Zurich")
    ).toEqual({
      date: "2026-07-01",
      minutes: 7 * 60,
    })
  })

  test("refuses an invalid timezone and an invalid date", () => {
    expect(() => localParts(new Date(), "Mars/Base")).toThrow(RangeError)
    expect(() => localParts(new Date(NaN), "Etc/UTC")).toThrow(RangeError)
  })

  test("parses HH:MM and refuses other times", () => {
    expect(parseTime("07:05")).toBe(425)
    for (const bad of ["7:00", "24:00", "07:60", "noon"])
      expect(() => parseTime(bad)).toThrow(RangeError)
  })

  test("counts and adds calendar days over a month and a leap day", () => {
    expect(daysBetween("2026-10-30", "2026-11-02")).toBe(3)
    expect(daysBetween("2026-11-02", "2026-10-30")).toBe(-3)
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01")
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02")
  })
})

const HOUR = 60

describe("momentAt", () => {
  test.each([
    ["America/New_York", "2026-12-24", 20 * HOUR + 30, "2026-12-25T01:30Z"],
    ["Pacific/Honolulu", "2026-12-24", 23 * HOUR, "2026-12-25T09:00Z"],
    ["Asia/Tokyo", "2026-12-25", 8 * HOUR, "2026-12-24T23:00Z"],
    ["Asia/Kolkata", "2026-12-25", 0, "2026-12-24T18:30Z"],
    ["Pacific/Kiritimati", "2026-12-25", 0, "2026-12-24T10:00Z"],
  ])("%s shows %s at the moment found", (timezone, date, minutes, at) => {
    expect(momentAt(date, minutes, timezone)).toEqual(new Date(at))
  })

  test("uses the offset of that hour on the days the clocks change", () => {
    const newYork = (date: string, hours: number) =>
      momentAt(date, hours * HOUR, "America/New_York")
    // Forward on March 14, 2027: 2 AM does not come, and 2:30 is half an hour after it would have.
    expect(newYork("2027-03-14", 0)).toEqual(new Date("2027-03-14T05:00Z"))
    expect(newYork("2027-03-14", 2.5)).toEqual(new Date("2027-03-14T07:30Z"))
    expect(newYork("2027-03-14", 9)).toEqual(new Date("2027-03-14T13:00Z"))
    // Back on November 1, 2026: 1:30 comes twice, and the first is meant.
    expect(newYork("2026-11-01", 0)).toEqual(new Date("2026-11-01T04:00Z"))
    expect(newYork("2026-11-01", 1.5)).toEqual(new Date("2026-11-01T05:30Z"))
    expect(newYork("2026-11-01", 9)).toEqual(new Date("2026-11-01T14:00Z"))
    expect(newYork("2026-11-02", 0)).toEqual(new Date("2026-11-02T05:00Z"))
  })
})

test("localDateTime writes a moment on the local clock with its own offset", () => {
  const written = (at: string, timezone: string) =>
    localDateTime(new Date(at), timezone)
  expect(written("2026-12-25T01:30:05Z", "America/New_York")).toBe(
    "2026-12-24T20:30:05-05:00"
  )
  expect(written("2026-07-01T12:00:00Z", "America/New_York")).toBe(
    "2026-07-01T08:00:00-04:00"
  )
  expect(written("2026-12-24T18:30:00Z", "Asia/Kolkata")).toBe(
    "2026-12-25T00:00:00+05:30"
  )
  expect(written("2026-12-24T18:30:00Z", "Etc/UTC")).toBe(
    "2026-12-24T18:30:00+00:00"
  )
  // The hour that comes twice is told apart by its offset.
  expect(written("2026-11-01T05:30:00Z", "America/New_York")).toBe(
    "2026-11-01T01:30:00-04:00"
  )
  expect(written("2026-11-01T06:30:00Z", "America/New_York")).toBe(
    "2026-11-01T01:30:00-05:00"
  )
})
