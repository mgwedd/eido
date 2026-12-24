import { expect, test } from "vitest"
import { messagesScope, personHandle } from "./index"
import type { MessagesConversation } from "./index"

const chat = (
  guid: string,
  over: Partial<MessagesConversation> = {}
): MessagesConversation => ({
  guid,
  service: "iMessage",
  style: "direct",
  displayName: null,
  participants: ["+15555550101"],
  lastMessageAt: null,
  writtenTo: true,
  ...over,
})

test("without the rule only the picked conversations are open", () => {
  expect([
    ...messagesScope({ conversations: ["b"] }, [chat("a"), chat("b")]),
  ]).toEqual([["b", "picked"]])
})

test("the rule opens one person the owner wrote to, and nothing else", () => {
  const scope = messagesScope({ conversations: [], everyoneWrittenTo: true }, [
    chat("person"),
    chat("mail", { participants: ["sam@example.org"] }),
    chat("never-answered", { writtenTo: false }),
    chat("old-reader", { writtenTo: undefined }),
    chat("group", { style: "group", participants: ["+15555550101"] }),
    chat("two-people", { participants: ["+15555550101", "+15555550102"] }),
    chat("short-code", { participants: ["72345"] }),
    chat("company", { participants: ["EXAMPLE"] }),
  ])
  expect([...scope]).toEqual([
    ["person", "written_to"],
    ["mail", "written_to"],
  ])
})

test("an exception holds against the rule, and a pick wins over an exception", () => {
  const scope = messagesScope(
    { conversations: ["b"], everyoneWrittenTo: true, except: ["a", "b"] },
    [chat("a"), chat("b", { participants: ["+15555550102"] })]
  )
  expect([...scope]).toEqual([["b", "picked"]])
})

test("an exception follows the person to another conversation with them", () => {
  const allowlist = {
    conversations: [],
    everyoneWrittenTo: true as const,
    except: ["iMessage;-;+15555550101", "SMS;-;Sam@example.org"],
  }
  const scope = messagesScope(allowlist, [
    // The excepted guid itself is gone from Messages here.
    chat("any;-;+15555550101"),
    chat("any;-;sam@example.org", { participants: ["sam@example.org"] }),
    chat("any;-;+15555550102", { participants: ["+15555550102"] }),
  ])
  expect([...scope.keys()]).toEqual(["any;-;+15555550102"])
})

const excepting = (excepted: string, handle: string) =>
  messagesScope(
    { conversations: [], everyoneWrittenTo: true, except: [excepted] },
    [chat(`any;-;${handle}`, { participants: [handle] })]
  ).size

test.each([
  ["iMessage;-;+15555550101", "5555550101"],
  ["iMessage;-;+15555550101", "15555550101"],
  ["SMS;-;5555550101", "+15555550101"],
  ["SMS;-;15555550101", "+15555550101"],
  ["SMS;-;5555550101", "15555550101"],
  ["SMS;-;(555)555-0101", "+15555550101"],
  // The zero that some countries put before a number dialed at home.
  ["SMS;-;+441632960123", "01632960123"],
  ["SMS;-;01632960123", "+441632960123"],
  ["SMS;-;00441632960123", "+441632960123"],
  ["SMS;-;012345678", "+39012345678"],
])("the exception %s closes the same number as %s", (excepted, handle) => {
  expect(excepting(excepted, handle)).toBe(0)
})

test.each([
  ["another number", "iMessage;-;+15555550101", "+15555550102"],
  [
    "the same end after another area code",
    "SMS;-;+12025550101",
    "+13025550101",
  ],
  ["another country", "SMS;-;+15555550101", "+445555550101"],
  ["a short code that a number ends with", "SMS;-;50101", "+15555550101"],
  [
    "another address of the same person",
    "SMS;-;+15555550101",
    "sam@example.org",
  ],
  [
    "an address that starts with the number",
    "SMS;-;5555550101",
    "5555550101@example.org",
  ],
])("an exception leaves %s open", (_what, excepted, handle) => {
  expect(excepting(excepted, handle)).toBe(1)
})

test("an exception closes the number under which Messages lists the conversation", () => {
  const scope = messagesScope(
    { conversations: [], everyoneWrittenTo: true, except: ["excepted"] },
    [chat("excepted"), chat("other", { participants: ["5555550101"] })]
  )
  expect(scope.size).toBe(0)
})

test("the rule stops at 1000 and keeps the newest", () => {
  const many = Array.from({ length: 1001 }, (_, index) => chat(`c${index}`))
  const scope = messagesScope(
    { conversations: ["picked"], everyoneWrittenTo: true },
    many
  )
  expect(scope.size).toBe(1000)
  expect(scope.has("c998")).toBe(true)
  expect(scope.has("c999")).toBe(false)
})

test.each([
  ["+1 555 555 0101", false],
  ["+1(555)555-0101", true],
  ["12345678", false],
  ["123456789", true],
  ["a@b", true],
  ["a b@example.org", false],
])("personHandle(%s) is %s", (handle, person) => {
  expect(personHandle(handle)).toBe(person)
})
