import { describe, expect, test } from "vitest"
import {
  billLine,
  billLineText,
  daysTo,
  nextBills,
  type LineBill,
} from "../lib/bill-line"

/** Thursday, October 22, 2026. */
const TODAY = new Date(2026, 9, 22, 23, 30)

let nextId = 1
const on = (dueAt: string, over: Partial<LineBill> = {}): LineBill => ({
  id: nextId++,
  name: dueAt,
  dueAt,
  paid: false,
  ...over,
})
const drawn = (...bills: LineBill[]) =>
  billLine(bills, TODAY).map(
    ({ label, at, bills: here }) =>
      `${label} ${String(Math.round(at))} x${String(here.length)}`
  )

describe("billLine", () => {
  test("no bills draw no line", () => {
    expect(billLine([], TODAY)).toEqual([])
  })

  test("bills go where their day is, today at the start and the last at the end", () => {
    expect(drawn(on("2026-10-22"), on("2026-11-07"), on("2026-11-21"))).toEqual(
      ["Today 0 x1", "Nov 7 53 x1", "Nov 21 100 x1"]
    )
  })

  test("a line of less than two weeks keeps a near bill near the start", () => {
    expect(drawn(on("2026-10-23"))).toEqual(["Fri 7 x1"])
    expect(drawn(on("2026-10-29"))).toEqual(["Oct 29 50 x1"])
  })

  test("everything overdue is in one place at the start, before what is due today", () => {
    expect(drawn(on("2026-10-22"), on("2024-02-01"), on("2026-10-21"))).toEqual(
      ["Late 0 x2", "Today 20 x1"]
    )
    expect(
      billLine([on("2026-10-21"), on("2026-10-22")], TODAY).map(
        (point) => point.overdue
      )
    ).toEqual([true, false])
  })

  test("bills of one day share a place, in the order of their ids", () => {
    const [point] = billLine(
      [
        on("2026-10-26", { id: 9, name: "b" }),
        on("2026-10-26", { id: 2, name: "a" }),
      ],
      TODAY
    )
    expect(point?.bills.map((bill) => bill.name)).toEqual(["a", "b"])
  })

  test("neighbours keep room for their labels, also at the end", () => {
    expect(drawn(on("2026-10-22"), on("2026-10-23"), on("2026-10-24"))).toEqual(
      ["Today 0 x1", "Fri 20 x1", "Sat 40 x1"]
    )
    expect(drawn(on("2026-11-19"), on("2026-11-20"), on("2026-11-21"))).toEqual(
      ["Nov 19 60 x1", "Nov 20 80 x1", "Nov 21 100 x1"]
    )
  })

  test("one far date sits at the end under its own month and does not squeeze the near ones", () => {
    expect(drawn(on("2026-11-21"), on("2027-09-01"))).toEqual([
      "Nov 21 50 x1",
      "Sep 2027 100 x1",
    ])
  })

  test("several far dates share the end", () => {
    expect(drawn(on("2026-11-21"), on("2027-01-05"), on("2027-09-01"))).toEqual(
      ["Nov 21 50 x1", "Later 100 x2"]
    )
  })

  test("at most five places: what does not fit is later", () => {
    expect(
      drawn(
        ...["22", "23", "24", "25", "26", "27"].map((day) =>
          on(`2026-10-${day}`)
        )
      )
    ).toEqual([
      "Today 0 x1",
      "Fri 20 x1",
      "Sat 40 x1",
      "Sun 60 x1",
      "Later 100 x2",
    ])
  })

  test("a date this year but months away says its month, a new year's says the day until midsummer", () => {
    const may = new Date(2026, 0, 2)
    const label = (dueAt: string) => billLine([on(dueAt)], may)[0]?.label
    expect(label("2026-12-24")).toBe("Dec")
    expect(label("2026-03-01")).toBe("Mar 1")
  })

  test("says the same in words", () => {
    expect(
      billLineText(
        billLine(
          [
            on("2026-10-01", { name: "Slip fee" }),
            on("2026-10-23", { name: "Survey", paid: true }),
            on("2026-10-23", { name: "Fuel" }),
          ],
          TODAY
        )
      )
    ).toBe("Late: Slip fee. Fri: Survey, paid; Fuel.")
  })
})

test("daysTo counts calendar days on this device, whatever the hour", () => {
  expect(daysTo("2026-10-22", TODAY)).toBe(0)
  expect(daysTo("2026-10-23", TODAY)).toBe(1)
  expect(daysTo("2026-10-20", TODAY)).toBe(-2)
})

describe("nextBills", () => {
  const rows = (...dates: (string | null)[]) =>
    dates.map((dueAt, id) => ({ id, dueAt }))
  const shown = (limit: number, ...dates: (string | null)[]) =>
    nextBills(rows(...dates), TODAY, limit).map((row) => row.dueAt)

  test("a pile of old overdue bills leaves room for what comes next", () => {
    expect(
      shown(
        4,
        "2025-01-01",
        "2025-02-01",
        "2026-10-20",
        "2026-10-21",
        "2026-10-22",
        "2026-10-30",
        "2026-11-30"
      )
    ).toEqual(["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-30"])
  })

  test("with little to come, more of the overdue ones show", () => {
    expect(
      shown(4, "2025-01-01", "2025-02-01", "2025-03-01", "2026-10-22")
    ).toEqual(["2025-01-01", "2025-02-01", "2025-03-01", "2026-10-22"])
  })

  test("what has no date comes last", () => {
    expect(shown(4, null, "2026-10-30", "2026-10-21")).toEqual([
      "2026-10-21",
      "2026-10-30",
      null,
    ])
    expect(shown(1, null, "2026-10-30")).toEqual(["2026-10-30"])
  })
})
