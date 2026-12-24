import { describe, expect, test } from "vitest"
import type { GateMessagesAllowlist } from "@eido/schemas"
import {
  allowlistOf,
  changeOf,
  changeText,
  choiceOf,
  differs,
  quickChoice,
  rowLabel,
  rowLocked,
  rowMatches,
  rowOpen,
  rowsOf,
  ruleText,
  sameChoice,
  toggleRow,
  withoutPeople,
  type Choice,
  type MessagesRow,
  type QuickChoice,
  type RowPart,
} from "@/lib/messages-choice"
import { data, many, now, ruleDraft, signedList } from "./fixtures/messages"

const entries = data.conversations
const rows = rowsOf(entries)
const signed = choiceOf(signedList)

const row = (guid: string): MessagesRow => {
  const found = rows.find((r) => r.chats.some((chat) => chat.guid === guid))
  if (found === undefined) throw new Error(`no row for ${guid}`)
  return found
}
const press = (choice: Choice, ...guids: string[]) =>
  guids.reduce((now, guid) => toggleRow(now, row(guid), entries), choice)
const change = (next: GateMessagesAllowlist, from = signedList) =>
  changeOf(from, next, entries, rows)
const guids = (parts: readonly RowPart[]) =>
  parts.map(({ chats }) => chats.map((chat) => chat.guid))

describe("one row per person or group", () => {
  test("two chats with one number are one row; one name on two numbers is two", () => {
    expect(rows.map((r) => r.chats.map((chat) => chat.guid))).toEqual([
      ["chat-sam", "chat-sam-sms"],
      ["chat-trip"],
      ["chat-friend"],
      ["chat-sam-work"],
      ["chat-code"],
      ["chat-untitled"],
      ["chat-kim"],
      ["chat-sample"],
    ])
  })

  test("a handle is compared exactly", () => {
    const [first] = entries
    if (first === undefined) throw new Error("no entry")
    const spaced = {
      ...first,
      conversation: {
        ...first.conversation,
        guid: "spaced",
        participants: ["+1 5555550101"],
      },
    }
    expect(rowsOf([first, spaced])).toHaveLength(2)
  })

  test.each([
    ["chat-sam", "Sam Rivera +15555550101"],
    ["chat-friend", "friend@example.invalid"],
    ["chat-trip", "Trip planning: Ana Lima +15555550102, +15555550103"],
    ["chat-untitled", "+15555550106, +15555550107"],
  ])("%s is called %s", (guid, label) => {
    expect(rowLabel(row(guid))).toBe(label)
  })

  test("a chat that names nobody is called by its title, then its guid", () => {
    const [first] = entries
    if (first === undefined) throw new Error("no entry")
    const empty = (displayName: string | null) =>
      rowsOf([
        {
          ...first,
          conversation: {
            ...first.conversation,
            participants: [],
            displayName,
          },
        },
      ]).map(rowLabel)
    expect(empty("Old chat")).toEqual(["Old chat"])
    expect(empty(null)).toEqual(["chat-sam"])
  })
})

describe("search", () => {
  test.each([
    ["sam r", ["chat-sam", "chat-sam-work"]],
    ["ANA", ["chat-trip"]],
    ["trip", ["chat-trip"]],
    ["example.inv", ["chat-friend", "chat-sample"]],
    ["(555) 555-0109", ["chat-kim"]],
    ["+1 555 555 01 05", ["chat-sam-work"]],
    ["nobody", []],
  ])("%s", (query, expected) => {
    expect(
      rows.filter((r) => rowMatches(r, query)).map((r) => r.chats[0]?.guid)
    ).toEqual(expected)
  })

  test("nothing typed keeps every row, and accents do not matter", () => {
    expect(rows.every((r) => rowMatches(r, "  "))).toBe(true)
    const [first] = entries
    if (first === undefined) throw new Error("no entry")
    const [accented] = rowsOf([
      { ...first, names: [{ handle: "+15555550101", name: "Zoë Núñez" }] },
    ])
    if (accented === undefined) throw new Error("no row")
    expect(rowMatches(accented, "zoe nunez")).toBe(true)
  })
})

describe("pressing a row", () => {
  test("opens every chat with the person, the closed one of a partly open row too", () => {
    const open = (choice: Choice) =>
      rowOpen(row("chat-sam"), new Map([...choice.picked].map((g) => [g, 1])))
    expect(open(signed)).toBe("some")
    const all = press(signed, "chat-sam")
    expect(open(all)).toBe("all")
    expect(allowlistOf(all, entries, signedList)).toEqual({
      conversations: ["chat-sam", "chat-friend", "chat-sam-sms"],
    })
    const none = press(all, "chat-sam")
    expect(open(none)).toBe("none")
    expect(allowlistOf(none, entries, signedList)).toEqual({
      conversations: ["chat-friend"],
    })
  })

  const everyone = quickChoice("everyone", signed, rows, now)

  test("with the rule on, closing someone it opens adds all their chats to its exceptions", () => {
    const sam = press(everyone, "chat-sam", "chat-sam")
    expect(allowlistOf(sam, entries, signedList)).toEqual({
      conversations: [],
      everyoneWrittenTo: true,
      except: ["chat-sam", "chat-sam-sms"],
    })
    const back = press(sam, "chat-sam")
    expect(allowlistOf(back, entries, signedList)).toEqual({
      conversations: ["chat-sam-sms"],
      everyoneWrittenTo: true,
    })
  })

  test("with the rule on, a group or someone never written to is picked, and closing them is no exception", () => {
    const picked = press(everyone, "chat-trip", "chat-kim")
    expect(allowlistOf(picked, entries, signedList)).toEqual({
      conversations: ["chat-trip", "chat-kim"],
      everyoneWrittenTo: true,
    })
    expect(sameChoice(press(picked, "chat-trip", "chat-kim"), everyone)).toBe(
      true
    )
  })
})

describe("quick choices", () => {
  const withGroup = press(signed, "chat-trip")
  const set = (quick: QuickChoice) =>
    allowlistOf(quickChoice(quick, withGroup, rows, now), entries, signedList)

  test("everyone written to is the rule, not a list, and keeps the picked group", () => {
    expect(set("everyone")).toEqual({
      conversations: ["chat-trip"],
      everyoneWrittenTo: true,
    })
  })

  test("contacts are picked by when the last text was, with all their chats", () => {
    expect(set("month")).toEqual({
      conversations: ["chat-sam", "chat-trip", "chat-sam-sms"],
    })
    expect(set("year")).toEqual({
      conversations: ["chat-sam", "chat-trip", "chat-sam-sms", "chat-sam-work"],
    })
  })

  test("none closes the groups too; taking a chip off keeps them", () => {
    expect(set("none")).toEqual({ conversations: [] })
    expect(
      allowlistOf(
        withoutPeople(quickChoice("everyone", withGroup, rows, now), rows),
        entries,
        signedList
      )
    ).toEqual({ conversations: ["chat-trip"] })
  })

  test("contacts stop at 1000 chats, the newest first", () => {
    const list = many(1200).conversations.map((entry, index) => ({
      ...entry,
      names: [{ handle: `friend${index}@example.invalid`, name: "Ana Lima" }],
      conversation: {
        ...entry.conversation,
        lastMessageAt: now.toISOString(),
      },
    }))
    const { picked } = quickChoice(
      "year",
      choiceOf({ conversations: [] }),
      rowsOf(list),
      now
    )
    expect(picked.size).toBe(1000)
    expect(picked.has("chat-999")).toBe(true)
    expect(picked.has("chat-1000")).toBe(false)
  })
})

describe("the choice that is signed", () => {
  test("what the reader does not list now stays as it is signed; an unsigned one is left out", () => {
    const unlisted = {
      conversations: ["away", "chat-sam"],
      everyoneWrittenTo: true as const,
      except: ["left", "chat-friend"],
    }
    const edited = choiceOf({
      conversations: ["unknown", ...unlisted.conversations],
      everyoneWrittenTo: true,
      except: ["unknown-too", "chat-sam", ...unlisted.except],
    })
    expect(allowlistOf(edited, entries, unlisted)).toEqual({
      conversations: ["chat-sam", "away"],
      everyoneWrittenTo: true,
      except: ["chat-friend", "left"],
    })
  })

  test("closing a number closes its other forms too, and no other address", () => {
    const [first] = entries
    if (first === undefined) throw new Error("no entry")
    const listed = [
      ["whole", "+15555550101"],
      ["local", "5555550101"],
      ["mail", "sam@example.invalid"],
    ].map(([guid = "", handle = ""]) => ({
      ...first,
      conversation: {
        ...first.conversation,
        guid,
        participants: [handle],
        writtenTo: true,
      },
    }))
    const { opens } = changeOf(
      { conversations: [] },
      { conversations: [], everyoneWrittenTo: true, except: ["whole"] },
      listed,
      rowsOf(listed)
    )
    expect(guids(opens)).toEqual([["mail"]])
  })

  test("without the rule there are no exceptions", () => {
    expect(
      allowlistOf(
        { picked: new Set(), everyone: false, except: new Set(["chat-sam"]) },
        entries,
        signedList
      )
    ).toEqual({ conversations: [] })
  })
})

describe("what a change does", () => {
  test("names each chat that opens, closes and stays, and whom the rule leaves out", () => {
    const result = change(ruleDraft)
    expect(guids(result.opens)).toEqual([
      ["chat-trip"],
      ["chat-sam-work"],
      ["chat-sample"],
    ])
    expect(guids(result.closes)).toEqual([["chat-friend"]])
    expect(guids(result.stays)).toEqual([["chat-sam"]])
    expect(guids(result.excepted)).toEqual([["chat-friend"]])
    expect(changeText(result)).toBe("3 to open · 1 to close")
  })

  test("a chat that opens beside one that stays shows in both parts", () => {
    const result = change({
      conversations: ["chat-sam", "chat-friend", "chat-sam-sms"],
    })
    expect(guids(result.opens)).toEqual([["chat-sam-sms"]])
    expect(guids(result.stays)).toEqual([["chat-sam"], ["chat-friend"]])
  })

  test("the signed choice changes nothing", () => {
    const result = change(signedList)
    expect(differs(result)).toBe(false)
    expect(changeText(result)).toBe("No changes")
  })

  test("the rule alone is a change even when nobody opens or closes", () => {
    const from = { conversations: ["chat-friend"] }
    const [friend] = entries.filter(
      (entry) => entry.conversation.guid === "chat-friend"
    )
    if (friend === undefined) throw new Error("no friend")
    const result = changeOf(
      from,
      { conversations: ["chat-friend"], everyoneWrittenTo: true },
      [friend],
      rowsOf([friend])
    )
    expect(differs(result)).toBe(true)
    expect(changeText(result)).toBe("Only the rule changes")
  })

  test("an open chat the reader does not list is counted where it belongs", () => {
    const from = { conversations: [...signedList.conversations, "away"] }
    expect(change(from, from).unlisted).toEqual({ closes: 0, stays: 1 })
    expect(differs(change(from, from))).toBe(false)
    const closed = change(signedList, from)
    expect(closed.unlisted).toEqual({ closes: 1, stays: 0 })
    expect(changeText(closed)).toBe("1 to close")
  })
})

describe("the rule in one sentence", () => {
  const sentence = (next: GateMessagesAllowlist, from = signedList) =>
    ruleText(next, from, change(next, from).excepted)

  test.each<[string, GateMessagesAllowlist, GateMessagesAllowlist, string]>([
    [
      "on, with one exception named with the handle",
      { ...ruleDraft, except: ["chat-sam", "chat-sam-sms"] },
      signedList,
      "Eido reads everyone you have written to or write to later, except Sam Rivera +15555550101, and only the groups you pick. An exception covers one number or address. Another one of the same person is a conversation of its own.",
    ],
    [
      "on, with more exceptions counted",
      { ...ruleDraft, except: ["chat-sam", "chat-friend"] },
      signedList,
      "Eido reads everyone you have written to or write to later, except 2 people, and only the groups you pick. An exception covers one number or address. Another one of the same person is a conversation of its own.",
    ],
    [
      "on for everyone",
      { conversations: [], everyoneWrittenTo: true },
      signedList,
      "Eido reads everyone you have written to or write to later, and only the groups you pick.",
    ],
    [
      "turned off",
      signedList,
      ruleDraft,
      "Eido reads only the ones you picked, and nobody you write to later.",
    ],
    [
      "never on",
      signedList,
      signedList,
      "Eido reads only the ones you picked.",
    ],
    ["nothing open", { conversations: [] }, signedList, "Eido reads no texts."],
  ])("%s", (_name, next, from, text) => {
    expect(sentence(next, from)).toBe(text)
  })
})

describe("the 1000 chats a choice can hold", () => {
  const full = many(1001).conversations
  const [first] = rowsOf(full)
  const last = rowsOf(full).at(-1)
  if (first === undefined || last === undefined) throw new Error("no rows")
  const thousand = new Set(full.slice(0, 1000).map((e) => e.conversation.guid))

  test("a full list lets a row close and none open", () => {
    const choice = {
      picked: thousand,
      everyone: false,
      except: new Set<string>(),
    }
    expect(rowLocked(choice, last, "none")).toBe(true)
    expect(rowLocked(choice, first, "all")).toBe(false)
  })

  test("the rule takes no more than 1000 exceptions", () => {
    const choice = {
      picked: new Set<string>(),
      everyone: true,
      except: thousand,
    }
    expect(rowLocked(choice, last, "all")).toBe(true)
    expect(rowLocked(choice, first, "none")).toBe(false)
  })
})
