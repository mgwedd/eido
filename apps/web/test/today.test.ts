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

  // confirm.field is drawn by its own card and email.sort by its groups (queue-card.test.ts), never
  // as a list of their arguments.
  test.each(
    shapes
      .filter(
        ({ kind }) =>
          kind.const !== "confirm.field" && kind.const !== "email.sort"
      )
      .map(({ kind, args }) => [kind.const, Object.keys(args.properties)])
  )("%s has a label for each field", (kind, keys) => {
    const args = Object.fromEntries(keys.map((key) => [key, key]))
    const fields = buildCard(kind, JSON.stringify({ kind, args }))?.fields.map(
      ({ label }) => label
    )
    expect(fields?.filter((label) => keys.includes(label))).toEqual([])
  })
})

describe("who a message goes to, on a short line", () => {
  const label = (kind: PendingIntent["kind"], title: string) => {
    const now = new Date("2026-10-18T12:00:00.000Z")
    const { createdAt, ...rest } = intent("i1", "2026-10-18T10:00:00.000Z")
    const { title: short, detail } = pendingLabel(
      { ...rest, createdAt, kind, title },
      now,
      new Map()
    )
    return [short, detail]
  }

  test("the name first, and the rest of the address under it", () => {
    expect(
      label("email.send", "Email to dana@yard.example.invalid and 3 more")
    ).toEqual([
      "Email to dana and 3 more",
      "@yard.example.invalid · Waiting 2 h",
    ])
    expect(
      label("email.reply", "Reply to Dana Whitlock <dana@example.invalid>")
    ).toEqual(["Reply to Dana Whitlock", "dana@example.invalid · Waiting 2 h"])
    expect(label("messages.send", "Text to dana@example.invalid")[0]).toBe(
      "Text to dana"
    )
  })

  test.each([
    // A name that looks like an address must not stand in for the real one.
    ["email.send", "Email to bank@example.invalid <x@other.example.invalid>"],
    ["email.send", "Email to a@b@example.invalid"],
    ["email.draft", "Draft"],
    ["messages.send", "Text to +15550100"],
    // The owner's own words are never taken apart.
    ["things.add_todo", "Email to dana@example.invalid"],
  ] as const)("%s: %s stays whole", (kind, title) => {
    expect(label(kind, title)[0]).toBe(title)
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

  test("a text says who it goes to, as the gate wrote it", () => {
    const subtitle = "\u2068דנה\u2069 (+15555550101)"
    expect(
      pendingLabel(
        {
          ...intent("i2", complete.createdAt),
          kind: "messages.send",
          subtitle,
        },
        now,
        new Map()
      )
    ).toEqual({ title: "Messages · Send message", detail: subtitle })
  })

  test("says which mail an inbox clearing is for", () => {
    const clears = (connector: string): PendingIntent => ({
      ...intent("i1", "2026-10-18T10:00:00.000Z"),
      kind: "email.sort",
      connector,
    })
    expect(pendingLabel(clears("gmail"), now, new Map())).toEqual({
      title: "Email · Clear mail",
      detail: "Gmail · Waiting 2 h",
    })
    expect(pendingLabel(clears("proton-mail"), now, new Map()).detail).toBe(
      "Proton Mail · Waiting 2 h"
    )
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
