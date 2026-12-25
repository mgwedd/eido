import { afterEach, describe, expect, test, vi } from "vitest"
import {
  aloneText,
  apartText,
  canBatch,
  canJoin,
  itemName,
  mostWith,
  refusalText,
  selectable,
  togetherBy,
} from "../lib/queue/batch"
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
  test("Select all takes every step that takes a tap, but none already done in Things", () => {
    const todos = new Map([
      ["t2", { id: "t2", title: "Bins", status: "completed" as const }],
      ["t3", { id: "t3", title: "Ferns", status: "open" as const }],
    ])
    const intents = [
      waiting("i1", { injection: { reasons: ["fence-tag"] } }),
      waiting("i2", { thingsTodoId: "t2" }),
      waiting("i3", { thingsTodoId: "t3" }),
      waiting("i4"),
    ]
    expect(selectable(intents, todos)).toEqual(["i3", "i4"])
  })

  const mail = waiting("mail", { kind: "email.send", batchEligible: undefined })
  const event = (id: string) => waiting(id, { kind: "calendar.create" })
  const draft = waiting("draft", {
    kind: "email.draft",
    batchEligible: undefined,
  })

  test("how each step may be approved with others", () => {
    expect(togetherBy(waiting("a"))).toBe("tap")
    expect(togetherBy(draft)).toBe("tap")
    expect(togetherBy(event("e"))).toBe("passkey")
    expect(togetherBy(mail)).toBeUndefined()
    expect(
      togetherBy(waiting("f", { injection: { reasons: ["fence-tag"] } }))
    ).toBeUndefined()
    expect(togetherBy(waiting("c", { kind: "confirm.field" }))).toBeUndefined()
    expect(togetherBy(waiting("again", { confirm: "passkey" }))).toBe("passkey")
  })

  test("a step the gate only takes by tap never joins a signature", () => {
    expect(canJoin(draft, [waiting("a")])).toBe(true)
    expect(canJoin(event("e"), [waiting("a")])).toBe(true)
    expect(canJoin(draft, [event("e")])).toBe(false)
    expect(canJoin(draft, [waiting("a"), event("e")])).toBe(false)
    expect(canJoin(mail, [])).toBe(false)
  })

  test("fifty go with a tap, ten with a passkey", () => {
    const many = Array.from({ length: 60 }, (_, i) => waiting(`t${i}`))
    expect(selectable(many, NO_TODOS)).toHaveLength(50)
    expect(mostWith(many)).toBe(50)
    expect(canJoin(event("e"), many.slice(0, 9))).toBe(true)
    expect(canJoin(event("e"), many.slice(0, 10))).toBe(false)
    const events = Array.from({ length: 12 }, (_, i) => event(`e${i}`))
    expect(selectable(events, NO_TODOS)).toHaveLength(10)
  })

  test("Select all takes the taps when a signed step cannot go with them", () => {
    expect(selectable([event("e"), waiting("a"), draft], NO_TODOS)).toEqual([
      "a",
      "draft",
    ])
    expect(selectable([event("e"), waiting("a")], NO_TODOS)).toEqual(["e", "a"])
  })

  test("there is nothing to choose where no two can go together", () => {
    expect(canBatch([draft, event("e"), mail])).toBe(false)
    expect(canBatch([draft, waiting("a")])).toBe(true)
  })

  test("a refusal says what happened without speaking of a passkey nobody was asked for", () => {
    expect(refusalText("signature", "passkey")).toBe(
      "Your passkey wasn’t accepted. Nothing was approved."
    )
    expect(refusalText(undefined, "tap")).toBe(
      "Eido could not approve these. Nothing was approved."
    )
  })

  test("a device without a passkey approves several that take a tap, and no others", () => {
    const many = [waiting("a"), event("e1"), event("e2"), waiting("b")]
    expect(canBatch(many, false)).toBe(true)
    expect(selectable(many, NO_TODOS, false)).toEqual(["a", "b"])
    expect(canBatch([waiting("a"), event("e1"), event("e2")], false)).toBe(
      false
    )
    expect(apartText(event("e1"), false)).toBe(
      "Needs a passkey, and this device has none"
    )
  })

  test("the gate's word on how one is approved goes before the kind's", () => {
    // An edited draft of a file name takes the passkey, and may not go with the taps.
    const edited = waiting("m", {
      kind: "file.rename",
      confirm: "passkey",
      batchEligible: undefined,
    })
    expect(togetherBy(edited)).toBeUndefined()
    expect(togetherBy(waiting("a", { alone: true }))).toBeUndefined()
  })

  test.each([
    ["things.add_todo", true, "One at a time: contains flagged text"],
    ["email.send", true, "One at a time: contains flagged text"],
    ["messages.send", false, "One at a time: goes to another person"],
    ["calendar.create", false, "One at a time: sends an invitation"],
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
