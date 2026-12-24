import { afterEach, describe, expect, test, vi } from "vitest"

import {
  loadDoneAutomatically,
  selectDoneAutomatically,
} from "../lib/today-done"
import { entry } from "./fixtures/activity"

afterEach(() => vi.unstubAllGlobals())

test("asks the gate for the automatic changes, not for the newest rows of the log", async () => {
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ entries: [] }))
  )
  vi.stubGlobal("fetch", fetchMock)
  await loadDoneAutomatically(new AbortController().signal)
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/api/gate/audit?limit=50&view=automatic",
  ])
})

const shown = (
  ...rows: Parameters<typeof selectDoneAutomatically>[0][number][]
) => selectDoneAutomatically(rows, []).map(({ entry }) => entry)

describe("selectDoneAutomatically", () => {
  test("keeps automatic rows that can be undone or were", () => {
    const available = entry(5, { displayActor: "auto", undo: "available" })
    const done = entry(4, { displayActor: "auto", undo: "done" })
    expect(shown(available, done)).toEqual([available, done])
  })

  test("leaves out automatic rows with no undo, such as access events", () => {
    const access = entry(5, { displayActor: "auto", undo: "none" })
    expect(shown(access)).toEqual([])
  })

  test("leaves out rows the owner or the gate did", () => {
    const yours = entry(5, { displayActor: "you", undo: "available" })
    const gate = entry(4, { displayActor: "gate", undo: "available" })
    expect(shown(yours, gate)).toEqual([])
  })

  test("shows the latest three, in the order the gate sent them", () => {
    const rows = [6, 5, 4, 3].map((seq) =>
      entry(seq, { displayActor: "auto", undo: "available" })
    )
    expect(shown(...rows).map((row) => row.seq)).toEqual([6, 5, 4])
  })
})
