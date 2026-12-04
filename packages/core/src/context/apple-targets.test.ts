import { describe, expect, test } from "vitest"
import { plainContent } from "../inference/fence"
import { renderAppleTargetsBlock } from "./apple-targets"

const text = (parts: ReturnType<typeof renderAppleTargetsBlock>): string =>
  plainContent(parts)

describe("renderAppleTargetsBlock", () => {
  test("renders nothing when there is no calendar or list", () => {
    expect(renderAppleTargetsBlock({})).toEqual([])
    expect(
      renderAppleTargetsBlock({ calendars: [], reminderLists: [] })
    ).toEqual([])
  })

  test("lists calendars under their heading with the id the intent carries", () => {
    const out = text(
      renderAppleTargetsBlock({ calendars: [{ id: "c1", title: "Work" }] })
    )
    expect(out).toContain(
      "## Apple calendars (calendarId for apple.event_create)"
    )
    expect(out).toContain("- calendarId=c1 | Work")
    expect(out).not.toContain("reminder lists (listId")
  })

  test("lists reminder lists under their own heading", () => {
    const out = text(
      renderAppleTargetsBlock({ reminderLists: [{ id: "l1", title: "Tasks" }] })
    )
    expect(out).toContain(
      "## Apple reminder lists (listId for apple.reminder_create)"
    )
    expect(out).toContain("- listId=l1 | Tasks")
    expect(out).not.toContain("calendarId=")
  })

  test("the titles sit inside a fenced part, not in the leading text", () => {
    const parts = renderAppleTargetsBlock({
      calendars: [{ id: "c1", title: "Work" }],
    })
    expect(parts).toHaveLength(2)
    expect(parts[0]).toBe(
      "\n\nApple calendars and reminder lists you may name:\n"
    )
    expect(typeof parts[1]).not.toBe("string")
  })
})
