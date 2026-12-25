import { describe, expect, test } from "vitest"
import {
  isDateTime,
  validateAskFound,
  validateCoreApiAskRequest,
  validateCoreApiAskStopRequest,
} from "."

const ITEM = {
  documentId: "a".repeat(64),
  source: "gmail",
  title: "Slip lease",
  occurredAt: "2030-01-04T00:00:00.000Z",
}
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"

describe("the found event of an Ask stream", () => {
  test.each([
    ["one item", { items: [ITEM] }, true],
    [
      "an item with no title or date",
      { items: [{ documentId: "a".repeat(64), source: "things" }] },
      true,
    ],
    ["five items", { items: Array.from({ length: 5 }, () => ITEM) }, true],
    ["six items", { items: Array.from({ length: 6 }, () => ITEM) }, false],
    ["no items", { items: [] }, false],
    ["an item's text", { items: [{ ...ITEM, body: "x" }] }, false],
    [
      "a day with no time",
      { items: [{ ...ITEM, occurredAt: "2030-01-04" }] },
      false,
    ],
  ])("%s", (_, value, ok) => {
    expect(validateAskFound(value).ok).toBe(ok)
  })
})

describe("stopping an Ask question", () => {
  test("a question may carry its own id, a lower-case UUID", () => {
    expect(validateCoreApiAskRequest({ question: "x", askId: ID }).ok).toBe(
      true
    )
    expect(validateCoreApiAskRequest({ question: "x", askId: "1" }).ok).toBe(
      false
    )
  })

  test("a stop names exactly one question", () => {
    expect(validateCoreApiAskStopRequest({ askId: ID }).ok).toBe(true)
    expect(validateCoreApiAskStopRequest({}).ok).toBe(false)
    expect(validateCoreApiAskStopRequest({ askId: ID.toUpperCase() }).ok).toBe(
      false
    )
  })
})

test("isDateTime tells a moment from a day", () => {
  expect(isDateTime("2030-01-04T09:30:00Z")).toBe(true)
  expect(isDateTime("2030-01-04")).toBe(false)
  expect(isDateTime("2030-02-30T09:30:00Z")).toBe(false)
})
