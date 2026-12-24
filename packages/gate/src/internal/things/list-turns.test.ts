import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { LIST_BUDGET_MS, LIST_TIMEOUT_MS, oneListAtATime } from "./list-turns"
import type { ThingsCallOptions, ThingsScriptRunner } from "./runner"

type Call = {
  script: string
  argv: readonly string[]
  options: ThingsCallOptions | undefined
  finish: (stdout: string) => void
  fail: (error: Error) => void
}

/** A runner whose scripts run until the test ends them. */
function heldRunner() {
  const calls: Call[] = []
  const run: ThingsScriptRunner = (script, argv = [], options) =>
    new Promise((finish, fail) =>
      calls.push({ script, argv, options, finish, fail })
    )
  const call = (index: number): Call => {
    const found = calls[index]
    if (found === undefined) throw new Error(`no call ${index}`)
    return found
  }
  const started = () =>
    calls.map(({ script, argv }) => [script, ...argv].join(" "))
  return { run, call, started }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("oneListAtATime", () => {
  test("starts the next list only when the one before it ended, in the order asked", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    const today = things("list-todos", ["Today"])
    const tags = things("list-tags")
    const due = things("list-deadline", ["7"])
    await settle()
    expect(started()).toEqual(["list-todos Today"])
    call(0).finish("today")
    expect(await today).toBe("today")
    await settle()
    expect(started()).toEqual(["list-todos Today", "list-tags"])
    call(1).finish("tags")
    expect(await tags).toBe("tags")
    await settle()
    call(2).finish("due")
    expect(await due).toBe("due")
  })

  test("a list that failed lets the next one start", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    const first = expect(things("list-areas")).rejects.toThrow("away")
    const second = things("list-tags")
    await settle()
    call(0).fail(new Error("away"))
    await first
    await settle()
    expect(started()).toEqual(["list-areas", "list-tags"])
    call(1).finish("")
    await second
  })

  test("the same question asked meanwhile gets the same answer; asked later it is a new read", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    const asked = [
      things("list-todos", ["Today"]),
      things("list-todos", ["Today"]),
      things("list-todos", ["Inbox"]),
    ]
    await settle()
    call(0).finish("today")
    await settle()
    call(1).finish("inbox")
    expect(await Promise.all(asked)).toEqual(["today", "today", "inbox"])
    const later = things("list-todos", ["Today"])
    await settle()
    call(2).finish("today again")
    expect(await later).toBe("today again")
    expect(started()).toEqual([
      "list-todos Today",
      "list-todos Inbox",
      "list-todos Today",
    ])
  })

  test("a change ends the sharing, so what is asked after it is read after it", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    const before = things("list-todos", ["Today"])
    await settle()
    const write = things("complete-todo", ["id"], { idempotencyKey: "k" })
    const during = things("list-todos", ["Today"])
    call(1).finish("id")
    await write
    const after = things("list-todos", ["Today"])
    call(0).finish("old")
    expect(await before).toBe("old")
    await settle()
    call(2).finish("during")
    expect(await during).toBe("during")
    await settle()
    call(3).finish("new")
    expect(await after).toBe("new")
    expect(started()).toHaveLength(4)
  })

  test("a change and a look at one item do not wait for a list, and keep their options", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    void things("list-todos", ["Anytime"])
    await settle()
    void things("get-todo", ["id"])
    void things("read-item-state", ["id"])
    void things("schedule-todo", ["id", "today"], { idempotencyKey: "k" })
    await settle()
    expect(started()).toEqual([
      "list-todos Anytime",
      "get-todo id",
      "read-item-state id",
      "schedule-todo id today",
    ])
    expect(call(1).options).toBeUndefined()
    expect(call(3).options).toEqual({ idempotencyKey: "k" })
  })

  test("a list gets 45 s, or what its wait left of 50 s", async () => {
    const { run, call } = heldRunner()
    const things = oneListAtATime(run)
    void things("list-todos", ["Anytime"])
    void things("list-tags")
    await settle()
    expect(call(0).options).toEqual({ timeoutMs: LIST_TIMEOUT_MS })
    await vi.advanceTimersByTimeAsync(30_000)
    call(0).finish("")
    await settle()
    expect(call(1).options).toEqual({ timeoutMs: LIST_BUDGET_MS - 30_000 })
  })

  test("a list whose turn does not come in time is busy, and never starts", async () => {
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run)
    void things("list-todos", ["Anytime"])
    const late = expect(things("list-tags")).rejects.toMatchObject({
      code: "things_unavailable",
      reason: "busy",
    })
    await vi.advanceTimersByTimeAsync(LIST_BUDGET_MS)
    await late
    call(0).finish("")
    await settle()
    expect(started()).toEqual(["list-todos Anytime"])
    const next = things("list-areas")
    await settle()
    call(1).finish("areas")
    expect(await next).toBe("areas")
  })

  test("a turn that comes with no time left is not used", async () => {
    let at = 0
    const { run, call, started } = heldRunner()
    const things = oneListAtATime(run, () => at)
    void things("list-todos", ["Anytime"])
    const late = expect(things("list-tags")).rejects.toMatchObject({
      reason: "busy",
    })
    await settle()
    // The Mac slept: the clock moved, the timers did not.
    at = 3_600_000
    await settle()
    call(0).finish("")
    await late
    expect(started()).toEqual(["list-todos Anytime"])
  })
})
