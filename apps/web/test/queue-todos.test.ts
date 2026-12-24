import { afterEach, describe, expect, test, vi } from "vitest"
import { aloneText, batchable, itemName, selectable } from "../lib/queue/batch"
import { buildCard } from "../lib/queue/card"
import { loadTodos, NO_TODOS } from "../lib/queue/todos"
import type { PendingIntent } from "../lib/today"

afterEach(() => {
  vi.unstubAllGlobals()
})

const signal = new AbortController().signal

describe("loadTodos", () => {
  test("asks for nothing without an id, and for at most a hundred", async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(Response.json({ todos: [], url }))
    )
    vi.stubGlobal("fetch", fetchMock)
    await loadTodos([], signal)
    expect(fetchMock).not.toHaveBeenCalled()
    await loadTodos(
      Array.from({ length: 120 }, (_, i) => `t${i}`),
      signal
    )
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/,t99$/)
  })

  test.each([
    [
      "core refuses",
      () => Promise.resolve(new Response("{}", { status: 403 })),
    ],
    ["core is down", () => Promise.reject(new TypeError("network"))],
    [
      "the answer is not the schema's",
      () => Promise.resolve(Response.json({ todos: [{ id: "t1" }] })),
    ],
  ])("says the names could not be read when %s", async (_name, reply) => {
    vi.stubGlobal("fetch", vi.fn(reply))
    expect(await loadTodos(["t1"], signal)).toBeNull()
  })
})

const waiting = (
  id: string,
  over: Partial<PendingIntent> = {}
): PendingIntent => ({
  id,
  kind: "things.complete_todo",
  tier: "approval",
  state: "pending",
  origin: "reactive",
  createdAt: "2026-10-18T10:00:00.000Z",
  batchEligible: true,
  ...over,
})

describe("batch words", () => {
  test("Select all takes every eligible proposal up to the limit, but none already done in Things", () => {
    const todos = new Map([
      ["t2", { id: "t2", title: "Bins", status: "completed" as const }],
      ["t3", { id: "t3", title: "Ferns", status: "open" as const }],
    ])
    const intents = [
      waiting("i1", { batchEligible: undefined }),
      waiting("i2", { thingsTodoId: "t2" }),
      waiting("i3", { thingsTodoId: "t3" }),
      waiting("i4"),
      waiting("i5"),
    ]
    expect(selectable(intents, todos, 2)).toEqual(["i3", "i4"])
  })

  test("clearing two inboxes goes together, and with no to-do", () => {
    const sort = { kind: "email.sort" }
    const intents = [
      waiting("t1"),
      waiting("s1", sort),
      waiting("t2"),
      waiting("s2", sort),
    ]
    const ids = (chosen: string[]) =>
      batchable(intents, new Set(chosen)).map(({ id }) => id)
    expect(ids([])).toEqual(["t1", "s1", "t2", "s2"])
    expect(ids(["t2"])).toEqual(["t1", "t2"])
    expect(ids(["s2"])).toEqual(["s1", "s2"])
    expect(selectable(intents, new Map(), 10)).toEqual(["t1", "t2"])
    expect(selectable(intents, new Map(), 10, new Set(["s1"]))).toEqual([
      "s1",
      "s2",
    ])
  })

  test.each([
    ["things.add_todo", true, "One at a time: contains flagged text"],
    ["email.send", true, "One at a time: contains flagged text"],
    ["messages.send", false, "One at a time: goes to another person"],
    ["calendar.create", false, "One at a time: sends an invitation"],
    ["email.sort", false, "One at a time: changes your mailbox"],
    ["reminder.create", false, "One at a time"],
  ])("why %s (flagged: %s) is on its own", (kind, flagged, text) => {
    expect(
      aloneText(
        waiting("i1", {
          kind,
          ...(flagged ? { injection: { reasons: ["fence-tag"] } } : {}),
        })
      )
    ).toBe(text)
  })

  test("a result names a to-do as Things does when the payload holds only its id", () => {
    const view = buildCard(
      "things.complete_todo",
      '{"kind":"things.complete_todo","args":{"id":"t3"}}'
    )
    if (view === undefined) throw new Error("no card")
    expect(
      itemName(
        view,
        new Map([["t3", { id: "t3", title: "Ferns", status: "open" }]])
      )
    ).toBe("Ferns")
    expect(itemName(view, NO_TODOS)).toBe("Complete a to-do")
  })
})
