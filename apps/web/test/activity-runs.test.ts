import { describe, expect, test } from "vitest"
import { activityLines, kindsText, mergeRuns } from "../lib/activity-runs"
import { formatSpan } from "../lib/activity"
import { entry, run } from "./fixtures/activity"

const at = (seq: number, ts: string, patch = {}) => entry(seq, { ts, ...patch })

describe("activityLines", () => {
  test("a run is one line, and the rows around it stay in their order", () => {
    const rows = [
      at(9, "2026-10-18T09:20:00.000Z"),
      at(8, "2026-10-18T09:10:00.000Z", { run: "c1", target: "c2" }),
      at(7, "2026-10-18T09:06:00.000Z"),
      at(6, "2026-10-18T09:05:00.000Z", { run: "c1", target: "c1" }),
      at(5, "2026-10-18T08:00:00.000Z"),
    ]
    const lines = activityLines(rows, [run()])
    expect(lines.map((line) => line.entry.seq)).toEqual([9, 8, 7, 5])
    expect(lines[1]?.run?.entries.map((row) => row.seq)).toEqual([8, 6])
  })

  test("an undo the next day does not move the run to that day", () => {
    const undone = at(20, "2026-10-19T10:00:00.000Z", {
      run: "c1",
      target: "c2",
    })
    const change = at(8, "2026-10-18T09:10:00.000Z", {
      run: "c1",
      target: "c2",
    })
    const lines = activityLines([undone, change], [run()])
    expect(lines.map((line) => line.entry)).toEqual([change])
    expect(lines[0]?.run?.entries).toEqual([undone, change])
    // Until the older rows are loaded it stands where its newest row is.
    expect(activityLines([undone], [run()])[0]?.entry).toBe(undone)
  })

  test("a row read before its run had a second change still joins it", () => {
    const first = at(6, "2026-10-18T09:05:00.000Z", { target: "c1" })
    expect(activityLines([first], [run()])[0]?.run?.of.id).toBe("c1")
  })

  test("a row that names a run the gate did not describe stands alone", () => {
    const row = at(6, "2026-10-18T09:05:00.000Z", { run: "gone" })
    expect(activityLines([row], [])).toEqual([{ entry: row }])
  })
})

test("a run read again is as the newer answer says", () => {
  const older = run({ id: "c0" })
  const now = run({ changes: 4 })
  expect(mergeRuns([run(), older], [now])).toEqual([now, older])
})

test("kinds are named with their counts, most first", () => {
  expect(
    kindsText([
      { kind: "things.add_todo", count: 1 },
      { kind: "things.complete_todo", count: 3 },
    ])
  ).toBe("Complete a to-do 3 · Add a to-do 1")
})

test("a span within one minute is one time", () => {
  const time = formatSpan(
    "2026-10-18T09:05:01.000Z",
    "2026-10-18T09:05:40.000Z"
  )
  expect(time).not.toContain(" to ")
  expect(
    formatSpan("2026-10-18T09:05:01.000Z", "2026-10-18T09:09:40.000Z")
  ).toMatch(/:05.* to .*:09/)
})
