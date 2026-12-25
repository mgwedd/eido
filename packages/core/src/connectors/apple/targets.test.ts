import { describe, expect, test, vi } from "vitest"
import {
  loadAppleTargets,
  MAX_APPLE_TARGET_TITLE_CHARS,
  MAX_APPLE_TARGETS,
} from "./targets"

const both = { calendars: true, reminderLists: true }
const cal = (id: string, title = id, writable = true) => ({
  id,
  title,
  writable,
})

function client(calendars = [cal("c1")], lists = [cal("l1")]) {
  return {
    listCalendars: vi.fn(() => Promise.resolve({ calendars })),
    listReminderLists: vi.fn(() => Promise.resolve({ calendars: lists })),
  }
}

describe("loadAppleTargets", () => {
  test("keeps writable targets and drops read-only ones", async () => {
    const targets = await loadAppleTargets({
      client: client(
        [cal("c1", "Personal"), cal("c2", "Holidays", false)],
        [cal("l1", "Tasks"), cal("l2", "Shared", false)]
      ),
      want: both,
    })
    expect(targets).toEqual({
      calendars: [{ id: "c1", title: "Personal" }],
      reminderLists: [{ id: "l1", title: "Tasks" }],
      unread: [],
    })
  })

  test("an ids selection limits calendars but never reminder lists", async () => {
    const targets = await loadAppleTargets({
      client: client([cal("c1"), cal("c2")], [cal("l1"), cal("l2")]),
      selection: { kind: "ids", ids: ["c2"] },
      want: both,
    })
    expect(targets.calendars.map((c) => c.id)).toEqual(["c2"])
    expect(targets.reminderLists.map((l) => l.id)).toEqual(["l1", "l2"])
  })

  test("an all selection offers every writable calendar", async () => {
    const targets = await loadAppleTargets({
      client: client([cal("c1"), cal("c2")]),
      selection: { kind: "all" },
      want: both,
    })
    expect(targets.calendars.map((c) => c.id)).toEqual(["c1", "c2"])
  })

  test("reads only the lists that were wanted", async () => {
    const c = client()
    const targets = await loadAppleTargets({
      client: c,
      want: { calendars: false, reminderLists: true },
    })
    expect(c.listCalendars).not.toHaveBeenCalled()
    expect(targets.calendars).toEqual([])
    expect(targets.reminderLists).toHaveLength(1)
  })

  test("a failing read yields no targets for that list and leaves the other intact", async () => {
    const c = client()
    c.listCalendars.mockRejectedValueOnce(new Error("helper down"))
    const targets = await loadAppleTargets({ client: c, want: both })
    expect(targets.calendars).toEqual([])
    expect(targets.reminderLists).toEqual([{ id: "l1", title: "l1" }])
    expect(targets.unread).toEqual(["calendar"])
  })

  test("caps the count, cuts long titles and collapses whitespace", async () => {
    const many = Array.from({ length: MAX_APPLE_TARGETS + 5 }, (_, i) =>
      cal(`c${String(i)}`)
    )
    const long = "x".repeat(MAX_APPLE_TARGET_TITLE_CHARS + 30)
    const targets = await loadAppleTargets({
      client: client([...many, cal("wide", "  A \n\n B  ")]),
      want: { calendars: true, reminderLists: false },
    })
    expect(targets.calendars).toHaveLength(MAX_APPLE_TARGETS)
    const cut = await loadAppleTargets({
      client: client([cal("c1", long), cal("c2", "  A \n\n B  ")]),
      want: { calendars: true, reminderLists: false },
    })
    expect(cut.calendars[0]?.title).toBe(
      "x".repeat(MAX_APPLE_TARGET_TITLE_CHARS)
    )
    expect(cut.calendars[1]?.title).toBe("A B")
  })

  test("drops an id the model could not copy back unchanged", async () => {
    const targets = await loadAppleTargets({
      client: client([
        cal("ok-1"),
        cal("with\nnewline"),
        cal("x".repeat(1025)),
      ]),
      want: { calendars: true, reminderLists: false },
    })
    expect(targets.calendars.map((c) => c.id)).toEqual(["ok-1"])
  })
})
