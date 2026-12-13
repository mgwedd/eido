import { afterEach, describe, expect, test, vi } from "vitest"
import type { AppleClient } from "@eido/gate"
import { proposeIntents } from "./propose"
import type { ProposalRequest, ProposeDeps } from "./propose"
import { harness, seedNewsletters, type Harness } from "./propose.test-support"

const reply = (intents: unknown[]): string =>
  JSON.stringify({ result: "intents", intents })
const choice = (answer: string): string => JSON.stringify({ choice: answer })

const CALENDARS = [
  { id: "cal-1", title: "Personal", writable: true },
  { id: "cal-ro", title: "Holidays", writable: false },
  { id: "cal-2", title: "Work", writable: true },
]
const LISTS = [
  { id: "list-1", title: "Tasks", writable: true },
  { id: "list-2", title: "Groceries", writable: true },
]

function client(
  calendars: typeof CALENDARS,
  lists: typeof LISTS
): NonNullable<ProposeDeps["apple"]>["client"] {
  return {
    listCalendars: vi.fn(() => Promise.resolve({ calendars })),
    listReminderLists: vi.fn(() => Promise.resolve({ calendars: lists })),
    listReminders: vi.fn(() => Promise.resolve({ reminders: [] })),
  } satisfies Pick<
    AppleClient,
    "listCalendars" | "listReminderLists" | "listReminders"
  >
}

const EVENT = {
  kind: "apple.event_create",
  args: {
    calendarId: "cal-1",
    title: "Lunch with Cleo",
    start: "2030-03-04T12:00:00.000Z",
    end: "2030-03-04T13:00:00.000Z",
    allDay: false,
  },
}
const REMINDER = {
  kind: "apple.reminder_create",
  args: { listId: "list-1", title: "Call Cleo" },
}

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

async function setup(
  replies: string[],
  apple: NonNullable<ProposeDeps["apple"]>["client"],
  text: string,
  extra: Partial<ProposalRequest> = {}
): Promise<{ h: Harness; request: ProposalRequest }> {
  h = await harness({ replies })
  h.deps.apple = { client: apple }
  return {
    h,
    request: { id: "req-1", text, seed: seedNewsletters(h.db), ...extra },
  }
}

const lastContent = (current: Harness, call: number): string =>
  current.completions()[call]?.messages.at(-1)?.content ?? ""
const sent = (current: Harness): unknown[] =>
  current.gate.proposals.map((proposal) => proposal.intent)

const CAL_TEXT = "Add lunch with Cleo to my calendar"

describe("an Apple event on one of several calendars", () => {
  test("goes to the calendar the local model suggests, over the one the proposal named", async () => {
    const { h, request } = await setup(
      [reply([EVENT]), choice("2")],
      client(CALENDARS, LISTS),
      "Add lunch with Cleo to my work calendar"
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([
      { ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } },
    ])
  })

  test("is asked with the owner's words, the event and only the writable calendars", async () => {
    const { h, request } = await setup(
      [reply([EVENT]), choice("1")],
      client(CALENDARS, LISTS),
      "Add lunch with Cleo to my work calendar"
    )
    await proposeIntents(request, h.deps)
    const asked = lastContent(h, 1)
    expect(asked).toContain("Add lunch with Cleo to my work calendar")
    expect(asked).toContain("event: Lunch with Cleo")
    expect(asked).toContain("1. Personal")
    expect(asked).toContain("2. Work")
    expect(asked).not.toContain("Holidays")
  })

  test("asks the owner when the model is unsure, listing the Helper's calendars and sending nothing to the gate", async () => {
    const { h, request } = await setup(
      [reply([EVENT]), choice("unsure")],
      client(CALENDARS, LISTS),
      CAL_TEXT
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_choice",
      intents: [],
      choice: {
        target: "apple_calendar",
        options: [
          { value: "cal-1", label: "Personal" },
          { value: "cal-2", label: "Work" },
        ],
      },
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("rejects a suggestion outside the Helper's list and asks the owner", async () => {
    const { h, request } = await setup(
      [reply([EVENT]), choice("3")],
      client(CALENDARS, LISTS),
      CAL_TEXT
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("needs_choice")
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("goes to the calendar the owner picked without asking the model", async () => {
    const { h, request } = await setup(
      [reply([EVENT])],
      client(CALENDARS, LISTS),
      CAL_TEXT,
      { appleCalendar: "cal-2" }
    )
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([
      { ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } },
    ])
    expect(h.completions()).toHaveLength(1)
  })

  test("asks again when the owner's pick is not one of the Helper's calendars", async () => {
    const { h, request } = await setup(
      [reply([EVENT])],
      client(CALENDARS, LISTS),
      CAL_TEXT,
      { appleCalendar: "cal-ro" }
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_choice",
      choice: { target: "apple_calendar" },
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("with one writable calendar needs no question and is pinned to it", async () => {
    const { h, request } = await setup(
      [reply([{ ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } }])],
      client(CALENDARS.slice(1), LISTS),
      CAL_TEXT
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } },
    ])
    expect(h.completions()).toHaveLength(1)
  })
})

describe("an Apple reminder on one of several lists", () => {
  test("goes to the list the local model suggests", async () => {
    const { h, request } = await setup(
      [reply([REMINDER]), choice("2")],
      client(CALENDARS, LISTS),
      "Remind me to buy milk on my groceries list"
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...REMINDER, args: { ...REMINDER.args, listId: "list-2" } },
    ])
    expect(lastContent(h, 1)).toContain("reminder: Call Cleo")
  })

  test("asks the owner when the model is unsure, listing the Helper's lists", async () => {
    const { h, request } = await setup(
      [reply([REMINDER]), choice("unsure")],
      client(CALENDARS, LISTS),
      "Remind me to call Cleo"
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_choice",
      choice: {
        target: "apple_reminder_list",
        options: [
          { value: "list-1", label: "Tasks" },
          { value: "list-2", label: "Groceries" },
        ],
      },
    })
    expect(h.gate.proposals).toHaveLength(0)
  })

  test("with one list needs no question", async () => {
    const { h, request } = await setup(
      [reply([REMINDER])],
      client(CALENDARS, LISTS.slice(0, 1)),
      "Remind me to call Cleo"
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([REMINDER])
    expect(h.completions()).toHaveLength(1)
  })
})

describe("a reply with an event and a reminder", () => {
  const both = "Add lunch with Cleo to my calendar and remind me to call her"

  test("asks for the calendar first, then the list once the calendar is picked", async () => {
    const { h, request } = await setup(
      [reply([EVENT, REMINDER]), choice("unsure")],
      client(CALENDARS, LISTS),
      both
    )
    const first = await proposeIntents(request, h.deps)
    expect(first.choice?.target).toBe("apple_calendar")
    await h.close()
    const again = await setup(
      [reply([EVENT, REMINDER]), choice("unsure")],
      client(CALENDARS, LISTS),
      both,
      { appleCalendar: "cal-2" }
    )
    const second = await proposeIntents(again.request, again.h.deps)
    expect(second.choice?.target).toBe("apple_reminder_list")
    expect(again.h.gate.proposals).toHaveLength(0)
  })

  test("pins both picks, each on its own kind", async () => {
    const { h, request } = await setup(
      [reply([EVENT, REMINDER])],
      client(CALENDARS, LISTS),
      both,
      { appleCalendar: "cal-2", appleReminderList: "list-2" }
    )
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...EVENT, args: { ...EVENT.args, calendarId: "cal-2" } },
      { ...REMINDER, args: { ...REMINDER.args, listId: "list-2" } },
    ])
  })
})
