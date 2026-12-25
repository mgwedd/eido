import { describe, expect, test } from "vitest"
import { askScope, parsePlan, planPeriod } from "./plan"

describe("parsePlan", () => {
  test("a full plan, with terms trimmed", () => {
    expect(
      parsePlan(
        JSON.stringify({
          terms: [" invoice ", "acme"],
          after: "2030-01-01",
          before: "2030-02-01T00:00:00Z",
          wants: "count",
        })
      )
    ).toEqual({
      terms: ["invoice", "acme"],
      after: "2030-01-01",
      before: "2030-02-01T00:00:00Z",
      wants: "count",
    })
  })

  test("dates are optional", () => {
    expect(parsePlan('{"terms":["x"],"wants":"summarize"}')).toEqual({
      terms: ["x"],
      wants: "summarize",
    })
  })

  test.each([
    ["not JSON", "terms: x"],
    ["not an object", '["x"]'],
    ["null", "null"],
    ["no terms", '{"wants":"find"}'],
    ["empty terms", '{"terms":[],"wants":"find"}'],
    ["a blank term", '{"terms":["x","  "],"wants":"find"}'],
    ["a non-string term", '{"terms":["x",3],"wants":"find"}'],
    ["an unknown want", '{"terms":["x"],"wants":"delete"}'],
    ["a malformed after", '{"terms":["x"],"after":"last week","wants":"find"}'],
    ["a non-string before", '{"terms":["x"],"before":20300101,"wants":"find"}'],
  ])("rejects %s", (_, text) => {
    expect(parsePlan(text)).toBeNull()
  })
})

describe("askScope", () => {
  test("summarize is broad; find and count are focused", () => {
    expect(askScope({ terms: ["x"], wants: "summarize" })).toBe("broad")
    expect(askScope({ terms: ["x"], wants: "find" })).toBe("focused")
    expect(askScope({ terms: ["x"], wants: "count" })).toBe("focused")
  })
})

describe("planPeriod", () => {
  const period = (
    bounds: { after?: string; before?: string },
    timezone: string
  ) => planPeriod({ terms: ["x"], wants: "find", ...bounds }, timezone)

  test.each([
    ["America/New_York", "2026-12-24T05:00:00", "2026-12-25T05:00:00"],
    ["Pacific/Honolulu", "2026-12-24T10:00:00", "2026-12-25T10:00:00"],
    ["Asia/Tokyo", "2026-12-23T15:00:00", "2026-12-24T15:00:00"],
    ["Asia/Kolkata", "2026-12-23T18:30:00", "2026-12-24T18:30:00"],
    ["Etc/UTC", "2026-12-24T00:00:00", "2026-12-25T00:00:00"],
  ])("a date is the owner's day in %s", (timezone, start, end) => {
    expect(
      period({ after: "2026-12-24", before: "2026-12-25" }, timezone)
    ).toEqual({
      after: { at: start, day: "2026-12-24" },
      before: { at: end, day: "2026-12-25" },
    })
  })

  test("a day the clocks change is as long as it is", () => {
    expect(
      period({ after: "2026-11-01", before: "2026-11-02" }, "America/New_York")
    ).toMatchObject({
      after: { at: "2026-11-01T04:00:00" },
      before: { at: "2026-11-02T05:00:00" },
    })
    expect(
      period({ after: "2027-03-14", before: "2027-03-15" }, "America/New_York")
    ).toMatchObject({
      after: { at: "2027-03-14T05:00:00" },
      before: { at: "2027-03-15T04:00:00" },
    })
  })

  test("a time is one on the owner's clock, whatever offset follows it", () => {
    for (const time of ["T18:30:15", "T18:30:15Z", "T18:30:15.000+00:00"])
      expect(
        period({ after: `2026-12-24${time}` }, "America/New_York")
      ).toEqual({ after: { at: "2026-12-24T23:30:15", day: "2026-12-24" } })
    expect(
      period({ after: "2026-12-24T00:00:00Z" }, "America/New_York")
    ).toEqual({ after: { at: "2026-12-24T05:00:00", day: "2026-12-24" } })
  })

  test("a day with no time is before an hour of that day, and not before its midnight", () => {
    const before = (value: string) =>
      period({ before: value }, "America/New_York").before?.day
    expect(before("2026-12-24T18:30")).toBe("2026-12-25")
    expect(before("2026-12-24T00:00")).toBe("2026-12-24")
  })

  test("a plan with no dates has no period", () => {
    expect(period({}, "America/New_York")).toEqual({})
  })
})
