import { describe, expect, it } from "vitest"

import {
  EMPTY_HISTORY,
  formatHistory,
  KEEP_MS,
  parseHistory,
  stillKept,
  type History,
} from "./history.ts"
import { ID, NEW, OLD } from "./test-support.ts"

const full: History = {
  format: 1,
  lookedAt: 5,
  lookProblem: "checks_failed",
  found: {
    from: OLD,
    commit: NEW,
    news: [{ title: "A", text: "B.", kind: "fixed" }],
    details: ["One"],
    more: 3,
    databaseChanges: true,
    macSteps: ["Sign in again"],
    testsNotRun: ["mac"],
    node: ">=24",
  },
  last: {
    from: OLD,
    commit: NEW,
    result: "went_back",
    why: "did_not_start",
    at: "2026-01-02T03:04:05.000Z",
    news: [],
    seen: true,
  },
  ended: ID,
  installed: { commit: OLD, at: 7 },
  kept: [{ commit: OLD, backup: ID, at: 8 }],
  spent: ["x"],
}

describe("the history", () => {
  it("reads back what was written", () => {
    expect(parseHistory(formatHistory(full))).toEqual(full)
    expect(parseHistory(formatHistory(EMPTY_HISTORY))).toEqual(EMPTY_HISTORY)
  })

  it.each([undefined, "", "{", "[]", '{"format":2}'])(
    "counts %j as empty",
    (text) => expect(parseHistory(text)).toEqual(EMPTY_HISTORY)
  )

  it("leaves out each part it cannot use, and keeps the others", () => {
    const text = JSON.stringify({
      ...full,
      lookProblem: "tired",
      found: { ...full.found, commit: "main" },
      last: { ...full.last, result: "fine" },
      installed: { commit: OLD },
      kept: [{ commit: "../x", backup: ID, at: 1 }, ...full.kept, 7],
      spent: [1, "y"],
    })
    expect(parseHistory(text)).toEqual({
      format: 1,
      lookedAt: 5,
      ended: ID,
      kept: full.kept,
      spent: ["y"],
    })
    expect(parseHistory(JSON.stringify({ ...full, found: 1 })).found).toBe(
      undefined
    )
  })

  it("remembers the newest used offers only", () => {
    const spent = Array.from({ length: 60 }, (_, i) => String(i))
    const read = parseHistory(formatHistory({ ...EMPTY_HISTORY, spent }))
    expect(read.spent.at(0)).toBe("10")
    expect(read.spent.at(-1)).toBe("59")
  })

  it("keeps the version before for a week, and none before that one", () => {
    const older = { commit: NEW, backup: ID, at: 1 }
    const newer = { commit: OLD, backup: ID, at: 2 }
    const history = { ...EMPTY_HISTORY, kept: [older, newer] }
    expect(stillKept(history, 2 + KEEP_MS - 1)).toEqual([newer])
    expect(stillKept(history, 2 + KEEP_MS)).toEqual([])
  })
})
