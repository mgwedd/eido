import { INTENT_JSON_SCHEMA, INTENT_KINDS } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { buildCard } from "../lib/queue/card"
import {
  describeKind,
  needsYouSummary,
  pendingLabel,
  selectNeedsYou,
  type PendingIntent,
} from "../lib/today"

const intent = (id: string, createdAt: string): PendingIntent => ({
  id,
  kind: "email.send",
  tier: "approval",
  state: "pending",
  origin: "reactive",
  createdAt,
})

test("describeKind names the source and action", () => {
  expect(describeKind("calendar.create")).toBe("Calendar · Send invitation")
})

describe("every kind in the schemas reads as words", () => {
  type Shape = {
    kind: { const: string }
    args: { properties: Record<string, unknown> }
  }
  const shapes = (
    INTENT_JSON_SCHEMA as unknown as { oneOf: { properties: Shape }[] }
  ).oneOf.map(({ properties }) => properties)

  test.each([...INTENT_KINDS])("%s has a label", (kind) => {
    expect(describeKind(kind)).toMatch(/^[A-Z][A-Za-z ]+ · [A-Z][a-z -]+$/)
  })

  // confirm.field is drawn by its own card, never as a list of its arguments.
  test.each(
    shapes
      .filter(({ kind }) => kind.const !== "confirm.field")
      .map(({ kind, args }) => [kind.const, Object.keys(args.properties)])
  )("%s has a label for each field", (kind, keys) => {
    const args = Object.fromEntries(keys.map((key) => [key, key]))
    const fields = buildCard(kind, JSON.stringify({ kind, args }))?.fields.map(
      ({ label }) => label
    )
    expect(fields?.filter((label) => keys.includes(label))).toEqual([])
  })
})

describe("pendingLabel", () => {
  const now = new Date("2026-10-18T12:00:00.000Z")
  const complete: PendingIntent = {
    ...intent("i1", "2026-10-18T10:00:00.000Z"),
    kind: "things.complete_todo",
    thingsTodoId: "t1",
  }
  const named = (
    status: "open" | "completed" | "canceled" | "gone",
    title = "Ferns"
  ) => new Map([["t1", { id: "t1", title, status }]])

  test("the gate's title wins over the name Things has", () => {
    expect(
      pendingLabel(
        { ...complete, kind: "things.update_todo", title: "Water ferns" },
        now,
        named("open")
      )
    ).toEqual({
      title: "Water ferns",
      detail: "Things · Change a to-do · Waiting 2 h",
    })
  })

  test("says a to-do was already finished in Things", () => {
    expect(pendingLabel(complete, now, named("completed")).detail).toBe(
      "Things · Complete a to-do · Already completed in Things · Waiting 2 h"
    )
    expect(pendingLabel(complete, now, named("canceled", "")).detail).toBe(
      "Already cancelled in Things · Waiting 2 h"
    )
    expect(pendingLabel(complete, now, named("gone")).detail).toBe(
      "Things · Complete a to-do · No longer an open to-do in Things · Waiting 2 h"
    )
  })

  test("names the routine it is from, also where the gate wrote the second line", () => {
    const routine = { id: "plants", name: "Water the plants" }
    expect(pendingLabel({ ...complete, routine }, now, new Map()).detail).toBe(
      "From your routine Water the plants · Waiting 2 h"
    )
    expect(
      pendingLabel(
        { ...complete, routine, title: "Ferns", subtitle: "71% sure" },
        now,
        new Map()
      ).detail
    ).toBe("71% sure · From your routine Water the plants")
  })

  test("the action alone when nothing names it", () => {
    expect(pendingLabel(complete, now, new Map())).toEqual({
      title: "Things · Complete a to-do",
      detail: "Waiting 2 h",
    })
  })
})

test("describeKind shows an unknown kind as sent", () => {
  expect(describeKind("widget.spin")).toBe("widget.spin")
})

test("selectNeedsYou orders oldest first and keeps five", () => {
  const intents = [6, 5, 4, 3, 2, 1].map((day) =>
    intent(`i${day}`, `2026-10-0${day}T09:00:00.000Z`)
  )
  expect(selectNeedsYou(intents).map((i) => i.id)).toEqual([
    "i1",
    "i2",
    "i3",
    "i4",
    "i5",
  ])
})

test.each([
  [0, "Nothing needs you"],
  [1, "1 item needs you"],
  [2, "2 items need you"],
])("needsYouSummary(%i)", (count, expected) => {
  expect(needsYouSummary(count)).toBe(expected)
})
