import { INTENT_RESULT_JSON_SCHEMA, validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { onOwnersTime } from "./owners-times"
import { holdsMoment } from "./prompt"

const intent = (kind: string, args: object): Intent => {
  const checked = validateIntent({ kind, args })
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}
const due = (at: string) =>
  intent("apple.reminder_create", { listId: "l", title: "Call Cleo", due: at })
const event = (start: string, end: string, allDay = false) =>
  intent("apple.event_create", {
    calendarId: "c",
    title: "Lunch",
    start,
    end,
    allDay,
  })
const invitation = (start: string, end: string, allDay: boolean) =>
  intent("calendar.create", {
    entity: "personal",
    title: "Lunch",
    start,
    end,
    allDay,
  })

const placed = (given: Intent, timezone: string) => {
  const { intent: result, failures } = onOwnersTime(
    given,
    "$.intents[0]",
    timezone
  )
  const {
    start,
    end,
    due: dueAt,
  }: Record<string, unknown> = {
    ...result.args,
  }
  return { times: [start, end, dueAt].filter(Boolean), failures }
}

describe("onOwnersTime", () => {
  test.each([
    ["America/New_York", "2026-12-25T09:00:00-05:00"],
    ["Pacific/Honolulu", "2026-12-25T09:00:00-10:00"],
    ["Asia/Kolkata", "2026-12-25T09:00:00+05:30"],
    ["Etc/UTC", "2026-12-25T09:00:00.000Z"],
    ["Etc/UTC", "2026-12-25T09:00:00+00:00"],
    // Either 1:30 of the night the clocks go back.
    ["America/New_York", "2026-11-01T01:30:00-04:00"],
    ["America/New_York", "2026-11-01T01:30:00-05:00"],
  ])("a time on the clock of %s stands as written: %s", (timezone, at) => {
    expect(placed(due(at), timezone)).toEqual({ times: [at], failures: [] })
  })

  test("a time with the offset of the other half of the year keeps its hour", () => {
    // Asked on Halloween for the morning after, when the clocks have gone back.
    expect(
      placed(
        event("2026-11-01T09:00:00-04:00", "2026-11-01T10:00:30-04:00"),
        "America/New_York"
      )
    ).toEqual({
      times: ["2026-11-01T09:00:00-05:00", "2026-11-01T10:00:30-05:00"],
      failures: [],
    })
    // And in March for the day they go forward.
    expect(
      placed(due("2027-03-14T09:00:00-05:00"), "America/New_York").times
    ).toEqual(["2027-03-14T09:00:00-04:00"])
    // 2:30 does not come that night: the hour after it does.
    expect(
      placed(due("2027-03-14T02:30:00-05:00"), "America/New_York").times
    ).toEqual(["2027-03-14T03:30:00-04:00"])
  })

  test("a time on any other clock is named, and stands as the moment it is", () => {
    for (const at of ["2026-12-25T14:00:00Z", "2026-12-25T09:00:00+01:00"])
      expect(placed(due(at), "America/New_York")).toEqual({
        times: [at],
        failures: [{ code: "time_not_local", path: "$.intents[0].args.due" }],
      })
    // London's winter offset is UTC's, so in summer only the letter tells them apart.
    expect(
      placed(due("2026-07-01T09:00:00Z"), "Europe/London").failures
    ).toHaveLength(1)
    expect(
      placed(due("2026-07-01T09:00:00+00:00"), "Europe/London").times
    ).toEqual(["2026-07-01T09:00:00+01:00"])
  })

  test("an all-day event keeps its dates, and an invitation's are its dates in UTC too", () => {
    const tokyo = [
      "2026-12-25T00:00:00+09:00",
      "2026-12-26T00:00:00+09:00",
    ] as const
    expect(placed(event(...tokyo, true), "Asia/Tokyo")).toEqual({
      times: [...tokyo],
      failures: [],
    })
    expect(placed(invitation(...tokyo, true), "Asia/Tokyo")).toEqual({
      times: ["2026-12-25T00:00:00Z", "2026-12-26T00:00:00Z"],
      failures: [],
    })
    const newYork = [
      "2026-12-25T00:00:00-05:00",
      "2026-12-26T00:00:00-05:00",
    ] as const
    expect(
      placed(invitation(...newYork, true), "America/New_York").times
    ).toEqual([...newYork])
  })

  test("every kind with a start, end or due is one the model is told about, and has it checked", () => {
    const [intents] = INTENT_RESULT_JSON_SCHEMA.oneOf ?? []
    const at = "2026-12-25T14:00:00Z"
    const values: Record<string, unknown> = {
      start: at,
      end: "2026-12-25T15:00:00Z",
      due: at,
      allDay: false,
    }
    const branches = intents?.properties?.["intents"]?.items?.oneOf ?? []
    const timed = branches.flatMap((branch) => {
      const kind = String(branch.properties?.["kind"]?.const)
      const args = branch.properties?.["args"]
      const fields = ["start", "end", "due"].filter(
        (field) => args?.properties?.[field] !== undefined
      )
      expect([kind, holdsMoment([kind])]).toEqual([kind, fields.length > 0])
      if (fields.length === 0) return []
      const given = intent(
        kind,
        Object.fromEntries(
          [...(args?.required ?? []), ...fields].map((field) => [
            field,
            values[field] ?? "x",
          ])
        )
      )
      const { failures } = onOwnersTime(given, "$", "America/New_York")
      expect(failures.map(({ path }) => path)).toEqual(
        fields.map((field) => `$.args.${field}`)
      )
      return [kind]
    })
    expect(timed).toHaveLength(6)
  })

  test("an intent with no moment is left as it is", () => {
    const todo = intent("things.add_todo", { title: "x", when: "tomorrow" })
    expect(onOwnersTime(todo, "$", "Asia/Tokyo")).toEqual({
      intent: todo,
      failures: [],
    })
  })
})
