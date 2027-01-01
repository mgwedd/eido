import { afterEach, describe, expect, test } from "vitest"
import type { AppleClient } from "@eido/gate"
import { WRITABLE, knowEventDetails } from "../context/apple-event.test-support"
import { indexEvents } from "../context/context.test-support"
import { proposeIntents } from "./propose"
import type { ProposeDeps } from "./propose"
import { harness, type Harness } from "./propose.test-support"

// What the owner says in their own time reaches the gate as that moment.

const LISTS = {
  calendars: [{ id: "list-1", title: "Tasks", writable: true }],
}
const client: NonNullable<ProposeDeps["apple"]>["client"] = {
  listCalendars: () =>
    Promise.resolve({
      calendars: [{ id: "cal-1", title: "Personal", writable: true }],
    }),
  listReminderLists: () => Promise.resolve(LISTS),
  listReminders: () => Promise.resolve({ reminders: [] }),
} satisfies Pick<
  AppleClient,
  "listCalendars" | "listReminderLists" | "listReminders"
>

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

const reminder = (due: string): string =>
  JSON.stringify({
    result: "intents",
    intents: [
      {
        kind: "apple.reminder_create",
        args: { listId: "list-1", title: "Call the plumber", due },
      },
    ],
  })

async function proposed(
  text: string,
  replies: string[],
  now: string,
  timezone: string,
  before: (harness: Harness) => void = () => undefined
) {
  h = await harness({ replies })
  before(h)
  const result = await proposeIntents(
    { id: "req-1", text },
    { ...h.deps, apple: { client }, now: () => new Date(now), timezone }
  )
  return {
    result,
    args: h.gate.proposals.map(({ intent }) => intent),
    prompts: h
      .completions()
      .map(({ messages }) => messages.at(-1)?.content ?? ""),
  }
}

const REQUEST = "Remind me to call the plumber tomorrow at 9"

describe("a proposal's times", () => {
  test("the model is told the owner's date, time and zone, and how to write a time", async () => {
    const { args, prompts, result } = await proposed(
      REQUEST,
      [reminder("2026-12-25T09:00:00-05:00")],
      "2026-12-25T01:30:41Z",
      "America/New_York"
    )
    expect(result).toMatchObject({ status: "proposed", retried: false })
    expect(args).toMatchObject([{ args: { due: "2026-12-25T09:00:00-05:00" } }])
    expect(prompts[0]).toContain(
      "\n\nIt is now Thursday, December 24, 2026, 8:30 PM (America/New_York).\n\nOwner request:\n"
    )
    expect(prompts[0]).toContain("now is 2026-12-24T20:30:00-05:00.")
  })

  test("the note on writing times goes with the kinds that hold one", async () => {
    const { prompts } = await proposed(
      "Add a to-do to buy stamps",
      [
        JSON.stringify({
          result: "intents",
          intents: [{ kind: "things.add_todo", args: { title: "Buy stamps" } }],
        }),
      ],
      "2026-12-25T01:30:00Z",
      "America/New_York"
    )
    expect(prompts[0]).toContain("It is now Thursday, December 24, 2026")
    expect(prompts[0]).not.toContain("Write every start, end and due")
  })

  test("tomorrow at 9 is 9 on the night the clocks change", async () => {
    const { args, result } = await proposed(
      REQUEST,
      // October's offset, for the first morning of standard time.
      [reminder("2026-11-01T09:00:00-04:00")],
      "2026-10-31T22:00:00Z",
      "America/New_York"
    )
    expect(args).toMatchObject([{ args: { due: "2026-11-01T09:00:00-05:00" } }])
    expect(result.retried).toBe(false)
  })

  test("a time on another clock is asked about, and its answer is what is proposed", async () => {
    const { args, prompts, result } = await proposed(
      REQUEST,
      [reminder("2026-12-25T09:00:00Z"), reminder("2026-12-25T09:00:00+05:30")],
      "2026-12-24T16:00:00Z",
      "Asia/Kolkata"
    )
    expect(prompts[1]).toContain("- time_not_local at $.intents[0].args.due")
    expect(args).toMatchObject([{ args: { due: "2026-12-25T09:00:00+05:30" } }])
    expect(result).toMatchObject({ status: "proposed", retried: true })
  })

  test("one written so twice is the moment it says", async () => {
    const at = "2026-12-25T14:00:00Z"
    const { args, result } = await proposed(
      REQUEST,
      [reminder(at), reminder(at)],
      "2026-12-25T01:30:00Z",
      "America/New_York"
    )
    expect(args).toMatchObject([{ args: { due: at } }])
    expect(result.status).toBe("proposed")
  })

  test("a listed event is shown so that a copy of its times is the event's own", async () => {
    const start = "2026-12-24T20:00:00-05:00"
    const { args, prompts } = await proposed(
      "Rename the dentist event to Dentist checkup",
      [
        JSON.stringify({
          result: "intents",
          intents: [
            {
              kind: "apple.event_update",
              args: {
                id: "e1",
                calendarId: "cal-1",
                title: "Dentist checkup",
                start,
                end: "2026-12-24T21:00:00-05:00",
                allDay: false,
              },
            },
          ],
        }),
      ],
      "2026-12-24T17:00:00Z",
      "America/New_York",
      ({ db }) => {
        indexEvents(db, [
          {
            uid: "e1",
            title: "Dentist",
            start: "2026-12-25T01:00:00.000Z",
            end: "2026-12-25T02:00:00.000Z",
            ...WRITABLE,
          },
        ])
        knowEventDetails(db, "e1", { location: null, notes: null })
      }
    )
    expect(prompts[0]).toContain(
      `| Dentist | ${start} to 2026-12-24T21:00:00-05:00 | Thu, Dec 24, 2026, 8:00 PM to 9:00 PM |`
    )
    expect(args).toMatchObject([{ args: { start } }])
    expect(Date.parse(start)).toBe(Date.parse("2026-12-25T01:00:00.000Z"))
  })
})
