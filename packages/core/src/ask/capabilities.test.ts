import { afterEach, describe, expect, it } from "vitest"
import {
  rawTurn,
  storeFixture,
} from "../conversation/conversation.test-support"
import type { StoreFixture } from "../conversation/conversation.test-support"
import { computeLeanings, orderedCapabilities } from "./capabilities"

let fixture: StoreFixture
afterEach(() => {
  fixture.cleanup()
})

const DEFAULT_ORDER = ["email", "calendar", "files", "things"]
const areas = (caps: { area: string }[]): string[] => caps.map((c) => c.area)
const at = (day: number): string =>
  `2025-10-${String(day).padStart(2, "0")}T09:00:00Z`

async function ask(
  conversation: string,
  n: number,
  text: string,
  day: number
): Promise<void> {
  // Odd n is a user turn (see rawTurn).
  await fixture.store.appendTurn(
    conversation,
    rawTurn(n, text, { id: `${conversation}-${String(n)}`, at: at(day) })
  )
}

describe("computeLeanings", () => {
  it("counts each area an owner question names, across conversations", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "Any unread email from Cleo?", 10)
    await ask("c1", 3, "Did that email get a reply?", 11)
    await ask("c2", 1, "What meetings do I have?", 12)
    expect(computeLeanings(fixture.store)).toEqual({
      email: 2,
      calendar: 1,
      files: 0,
      things: 0,
    })
  })

  it("counts a question naming two areas for both", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "Is the meeting invite in my email?", 10)
    expect(computeLeanings(fixture.store)).toEqual({
      email: 1,
      calendar: 1,
      files: 0,
      things: 0,
    })
  })

  it("ignores the assistant's own turns, which repeat area words", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "hello", 10)
    await fixture.store.appendTurn(
      "c1",
      rawTurn(2, "I searched your email and calendar.", { at: at(10) })
    )
    expect(computeLeanings(fixture.store)).toEqual({
      email: 0,
      calendar: 0,
      files: 0,
      things: 0,
    })
  })

  it("ignores turns before the reset, and the turn at the reset itself", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "Any email from Cleo?", 10)
    await ask("c1", 3, "Any email from Dara?", 15)
    await ask("c1", 5, "Any email from Eli?", 20)
    expect(computeLeanings(fixture.store, at(15))).toEqual({
      email: 1,
      calendar: 0,
      files: 0,
      things: 0,
    })
  })

  it("rejects a reset that is not a date rather than counting everything", () => {
    fixture = storeFixture()
    expect(() => computeLeanings(fixture.store, "yesterday")).toThrow(
      RangeError
    )
  })
})

describe("orderedCapabilities", () => {
  it("is the fixed default order with no history", () => {
    fixture = storeFixture()
    expect(areas(orderedCapabilities(computeLeanings(fixture.store)))).toEqual(
      DEFAULT_ORDER
    )
  })

  it("puts the most-asked area first", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "What is on my to-do list?", 10)
    await ask("c1", 3, "Which tasks are overdue?", 11)
    await ask("c1", 5, "Any meetings today?", 12)
    expect(areas(orderedCapabilities(computeLeanings(fixture.store)))).toEqual([
      "things",
      "calendar",
      "email",
      "files",
    ])
  })

  it("keeps the default order among equal counts", () => {
    expect(
      areas(orderedCapabilities({ email: 0, calendar: 2, files: 2, things: 0 }))
    ).toEqual(["calendar", "files", "email", "things"])
  })

  it("falls back to the default order once a reset clears the history", async () => {
    fixture = storeFixture()
    await ask("c1", 1, "Which tasks are overdue?", 10)
    expect(
      areas(orderedCapabilities(computeLeanings(fixture.store, at(11))))
    ).toEqual(DEFAULT_ORDER)
  })

  it("carries each area's summary and a question to try", () => {
    const [first] = orderedCapabilities({
      email: 0,
      calendar: 0,
      files: 0,
      things: 0,
    })
    expect(first).toEqual({
      area: "email",
      summary: "search and read your mail",
      example: "What did the landlord write about the lease?",
    })
  })
})
