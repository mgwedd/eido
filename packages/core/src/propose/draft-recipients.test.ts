import { describe, expect, test } from "vitest"
import {
  bareAddress,
  draftBounds,
  parseAddress,
  withBareRecipients,
} from "./draft-recipients"

describe("parseAddress", () => {
  test.each([
    ["ada@example.invalid", "ada@example.invalid"],
    ["Ada Quill <Ada@Example.Invalid>", "ada@example.invalid"],
    [
      '"Boss <boss@corp.example>" <attacker@evil.example>',
      "attacker@evil.example",
    ],
    ['"Quill, \\"Ada\\"" <ada@example.invalid>', "ada@example.invalid"],
    ["ada@example.invalid (boss@corp.example)", "ada@example.invalid"],
    ["Ada (a (nested) comment) <ada@example.invalid>", "ada@example.invalid"],
  ])("%s", (raw, expected) => {
    expect(parseAddress(raw)).toBe(expected)
  })

  test.each([
    "",
    "no-at-sign",
    "a@b, c@d",
    "Ada <ada@example.invalid> trailing",
    "<a@b> <c@d>",
    "Ada <ada@example.invalid",
    '"unterminated <ada@example.invalid>',
    "ada@example.invalid (unterminated",
  ])("%j names no single address", (raw) => {
    expect(parseAddress(raw)).toBeNull()
  })
})

describe("bareAddress", () => {
  test.each([
    ["Ada Quill <Ada@Example.Invalid>", "Ada@Example.Invalid"],
    ["ada@example.invalid", "ada@example.invalid"],
    ["info@m\u00fcller.example", "info@xn--mller-kva.example"],
    // Not one address: the gate gets it as it is and refuses it.
    ["a@example.invalid\n\n,b@example.invalid", undefined],
    ["a@example.invalid, b@example.invalid", undefined],
    ["Ada", undefined],
  ])("%j", (raw, expected) => {
    expect(bareAddress(raw)).toBe(expected ?? raw)
  })

  test("the guests of an event are bare too, and the rest of an intent stays", () => {
    const event = {
      kind: "calendar.create" as const,
      args: {
        entity: "Personal",
        title: "Lunch <outdoors>",
        start: "2030-02-01T12:00:00Z",
        end: "2030-02-01T13:00:00Z",
        allDay: false,
        guests: ["Ada <ada@example.invalid>"],
      },
    }
    expect(withBareRecipients(event)).toEqual({
      ...event,
      args: { ...event.args, guests: ["ada@example.invalid"] },
    })
    const text = {
      kind: "messages.send" as const,
      args: {
        conversation: "iMessage;-;+15550100",
        to: "+15550100",
        service: "iMessage" as const,
        text: "On my way.",
      },
    }
    expect(withBareRecipients(text)).toEqual(text)
  })
})

describe("draftBounds", () => {
  test("a seed that is not a referable message has no bounds", () => {
    const db = { prepare: () => ({ all: () => [] }) } as never
    expect(draftBounds(db, [], "a".repeat(64))).toBeUndefined()
  })
})
