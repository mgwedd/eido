import { expect, test } from "vitest"
import { messagesScope, opensNoMore, personHandle } from "./index"
import type { GateMessagesAllowlist, MessagesConversation } from "./index"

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
  // The digit that mobile numbers had, or have only when called from abroad.
  ["iMessage;-;+5215512345678", "+525512345678"],
  ["iMessage;-;+525512345678", "+5215512345678"],
  ["SMS;-;+5491123456789", "+541123456789"],
  ["SMS;-;1123456789", "+5491123456789"],
  // Two numbers that end alike: closing one closes the other, and a pick opens it.
  ["SMS;-;+12025550101", "+13025550101"],
  ["SMS;-;+15555550101", "+445555550101"],
])("the exception %s closes the same number as %s", (excepted, handle) => {
  expect(excepting(excepted, handle)).toBe(0)
})

test.each([
  ["another number", "iMessage;-;+15555550101", "+15555550102"],
  [
    "a number that ends in the same eight",
    "SMS;-;+12025550101",
    "+12125550101",
  ],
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

test("numbers that end alike count as one only to close: a pick opens its own conversation", () => {
  const listed = [
    chat("iMessage;-;+525512345678", { participants: ["+525512345678"] }),
    chat("iMessage;-;+5215512345678", { participants: ["+5215512345678"] }),
  ]
  const picked = ["iMessage;-;+525512345678"]
  expect([...messagesScope({ conversations: picked }, listed).keys()]).toEqual(
    picked
  )
  expect([
    ...messagesScope(
      {
        conversations: picked,
        everyoneWrittenTo: true,
        except: ["iMessage;-;+5215512345678"],
      },
      listed
    ).keys(),
  ]).toEqual(picked)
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

const rule = (over: Partial<GateMessagesAllowlist> = {}) => ({
  conversations: [],
  everyoneWrittenTo: true as const,
  ...over,
})

test.each<[string, GateMessagesAllowlist, GateMessagesAllowlist, boolean]>([
  [
    "a pick less",
    { conversations: ["a", "b"] },
    { conversations: ["b"] },
    true,
  ],
  ["another pick", { conversations: ["a"] }, { conversations: ["b"] }, false],
  ["the rule", { conversations: ["a"] }, rule(), false],
  ["the rule taken off", rule(), { conversations: [] }, true],
  ["an exception more", rule(), rule({ except: ["a"] }), true],
  [
    "an exception less",
    rule({ except: ["a", "b"] }),
    rule({ except: ["b"] }),
    false,
  ],
  ["a pick in place of the rule", rule(), { conversations: ["a"] }, false],
])("tells whether a change opens no more: %s", (_name, before, after, less) => {
  expect(opensNoMore(before, after)).toBe(less)
})

test("under a full list, closing one opens the rule's next one and nothing else", () => {
  const handles = Array.from(
    { length: 1002 },
    (_, index) => `p${String(index)}@example.org`
  )
  const listed = [
    ...handles
      .slice(0, 1000)
      .map((handle) => chat(handle, { participants: [handle] })),
    chat("group", { style: "group" }),
    chat("never-answered", { writtenTo: false }),
    ...handles
      .slice(1000)
      .map((handle) => chat(handle, { participants: [handle] })),
  ]
  const after = rule({ except: ["p3@example.org"] })
  expect(opensNoMore(rule(), after)).toBe(true)
  const open = messagesScope(rule(), listed)
  expect(
    [...messagesScope(after, listed).keys()].filter((guid) => !open.has(guid))
  ).toEqual(["p1000@example.org"])
})

test("below that limit, what opens no more never opens a conversation that was closed", () => {
  const listed = [
    chat("iMessage;-;+15555550101"),
    chat("SMS;-;5555550101", { participants: ["5555550101"] }),
    chat("iMessage;-;sam@example.org", { participants: ["sam@example.org"] }),
    chat("iMessage;-;lee@example.org", {
      participants: ["lee@example.org"],
      writtenTo: false,
    }),
  ]
  const guids = listed.map(({ guid }) => guid)
  const subsets = guids.reduce<string[][]>(
    (all, guid) => [...all, ...all.map((some) => [...some, guid])],
    [[]]
  )
  const choices: GateMessagesAllowlist[] = subsets.flatMap((conversations) => [
    { conversations },
    ...subsets
      .filter((except) => !except.some((guid) => conversations.includes(guid)))
      .map((except) => rule({ conversations, except })),
  ])
  for (const before of choices)
    for (const after of choices) {
      if (!opensNoMore(before, after)) continue
      const open = messagesScope(before, listed)
      for (const guid of messagesScope(after, listed).keys())
        if (!open.has(guid)) throw new Error(`${guid} was closed`)
    }
})
