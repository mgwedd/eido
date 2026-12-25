import { describe, expect, it } from "vitest"
import {
  INTENT_KINDS,
  KIND_LIFETIME,
  LAPSE_REASONS,
  isFinalLapse,
  isLapseReason,
  lapseOf,
} from "./index"
import type { Intent } from "./index"

const DAY = 86_400_000
const AT = Date.parse("2026-03-02T09:00:00Z")
const iso = (at: number) => new Date(at).toISOString()

const event = (start?: string): Intent =>
  start === undefined
    ? { kind: "calendar.delete", args: { eventUid: "evt-1" } }
    : {
        kind: "calendar.create",
        args: {
          entity: "personal",
          title: "Slip inspection",
          start,
          end: iso(Date.parse(start) + 3_600_000),
          allDay: false,
        },
      }

describe("KIND_LIFETIME", () => {
  it("gives every kind a time", () => {
    for (const kind of INTENT_KINDS)
      expect(KIND_LIFETIME[kind].days, kind).toBeGreaterThan(0)
  })
})

describe("lapseOf", () => {
  it("counts a reply for two days and a to-do for two weeks", () => {
    expect(
      lapseOf(
        {
          kind: "email.reply",
          args: {
            messageId: "m-1",
            messageSha256: "0f".repeat(32),
            replyAll: false,
            to: ["ada@example.com"],
            body: "Yes.",
          },
        },
        AT
      )
    ).toEqual({ at: AT + 2 * DAY, reason: "lapsed_waited" })
    expect(
      lapseOf({ kind: "things.add_todo", args: { title: "Buy rope" } }, AT)
    ).toEqual({ at: AT + 14 * DAY, reason: "lapsed_waited" })
  })

  it.each([
    [1, 1, "lapsed_event_began"],
    [28, 28, "lapsed_event_began"],
    [60, 28, "lapsed_waited"],
  ])(
    "ends a change to an event %s days off after %s days",
    (days, after, reason) => {
      expect(lapseOf(event(iso(AT + days * DAY)), AT)).toEqual({
        at: AT + after * DAY,
        reason,
      })
    }
  )

  it("takes the earlier of the event's start now and its new one", () => {
    const later = event(iso(AT + 9 * DAY))
    expect(lapseOf(later, AT, iso(AT + 3 * DAY)).at).toBe(AT + 3 * DAY)
    expect(lapseOf(later, AT, iso(AT + 20 * DAY)).at).toBe(AT + 9 * DAY)
  })

  it.each([
    ["no known start", event(), undefined],
    ["a start that was past already", event(iso(AT - DAY)), undefined],
    ["a start that is no date", event(), "soon"],
  ])("counts two weeks for %s", (_case, intent, start) => {
    expect(lapseOf(intent, AT, start)).toEqual({
      at: AT + 14 * DAY,
      reason: "lapsed_waited",
    })
  })

  it("ignores an event start on a change that is about no event", () => {
    expect(
      lapseOf(
        { kind: "things.add_todo", args: { title: "Buy rope" } },
        AT,
        iso(AT + DAY)
      ).reason
    ).toBe("lapsed_waited")
  })
})

describe("isLapseReason", () => {
  it("knows the lapse codes and nothing an object has by itself", () => {
    expect(isLapseReason("lapsed_waited")).toBe(true)
    for (const other of ["toString", "closed", null, undefined])
      expect(isLapseReason(other)).toBe(false)
  })
})

it("only what still has a use can be put up again", () => {
  expect(
    Object.keys(LAPSE_REASONS).filter(
      (reason) => isLapseReason(reason) && isFinalLapse(reason)
    )
  ).toEqual(["lapsed_event_began", "lapsed_replaced", "lapsed_routine_changed"])
})
