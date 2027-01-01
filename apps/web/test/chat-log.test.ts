import { describe, expect, test } from "vitest"
import {
  activeCard,
  chatLog,
  announcedCard,
  emptyLog,
  placeHref,
  shownEntries,
  type ChatAction,
  type ChatLog,
} from "../lib/chat-log"

const after = (...actions: ChatAction[]): ChatLog =>
  actions.reduce(chatLog, emptyLog("main"))
const opens = (
  id: string,
  kind: "bills" | "waiting",
  over: {
    full?: boolean
    unasked?: boolean
    elsewhere?: boolean
    params?: Record<string, string>
  } = {}
): ChatAction => ({
  type: "open",
  id,
  kind,
  params: { intent: id },
  full: false,
  ...over,
})
const cards = (log: ChatLog) =>
  shownEntries(log).map((entry) => [
    entry.id,
    entry.type === "card" && entry.folded,
  ])

describe("a card the chat opens by itself", () => {
  test("comes into view without the keyboard, and the card in hand stays in hand", () => {
    const log = after(
      opens("1", "bills"),
      opens("2", "waiting", { unasked: true })
    )
    expect(log.show).toEqual({ id: "2" })
    expect(activeCard(log)?.id).toBe("1")
  })

  test("is the one to move through when none is in hand", () => {
    expect(
      activeCard(after(opens("1", "waiting", { unasked: true })))?.id
    ).toBe("1")
  })

  test("does not come over what is full size", () => {
    const log = after(
      opens("1", "bills", { full: true }),
      opens("2", "waiting", { unasked: true })
    )
    expect(log.full).toBe("1")
    expect(cards(log)).toEqual([
      ["1", false],
      ["2", false],
    ])
  })

  test("leaves its own kind full size where the owner has it, to fold when closed", () => {
    const log = after(
      opens("1", "waiting", { full: true }),
      opens("2", "waiting", { unasked: true })
    )
    expect(log.full).toBe("1")
    expect(cards(log)).toEqual([
      ["1", true],
      ["2", false],
    ])
  })

  test("leaves the card of its own kind that the owner is in open beside it", () => {
    const log = after(
      opens("1", "waiting"),
      opens("2", "waiting", { unasked: true })
    )
    expect(cards(log)).toEqual([
      ["1", false],
      ["2", false],
    ])
    expect(activeCard(log)?.id).toBe("1")
  })

  test("one the owner opens takes the keyboard and the full size", () => {
    const log = after(
      opens("1", "bills", { full: true }),
      opens("2", "waiting")
    )
    expect([log.full, log.active, log.show]).toEqual([
      "2",
      "2",
      { id: "2", focus: "2" },
    ])
  })
})

describe("cards of one thing opened over each other at full size", () => {
  const full = { full: true }
  const back = (id: string | null): ChatAction => ({ type: "full", id })
  const through = [
    opens("list", "bills", full),
    opens("one", "bills"),
    opens("two", "bills"),
  ]

  test("stay as they are, so Back returns to each", () => {
    const log = after(...through)
    expect(cards(log)).toEqual([
      ["list", false],
      ["one", false],
      ["two", false],
    ])
    expect(chatLog(log, back("one")).full).toBe("one")
    expect(chatLog(chatLog(log, back("one")), back("list")).full).toBe("list")
  })

  test("leave the one they were left from in the chat", () => {
    expect(cards(after(...through, back(null)))).toEqual([["two", false]])
    expect(cards(after(...through, back("list"), back(null)))).toEqual([
      ["list", false],
    ])
  })

  test("leave one fold where the first stood, when something came between", () => {
    const log = after(
      opens("list", "bills"),
      opens("queue", "waiting"),
      back("list"),
      opens("one", "bills"),
      opens("two", "bills"),
      back(null)
    )
    expect(cards(log)).toEqual([
      ["list", true],
      ["queue", false],
      ["two", false],
    ])
  })

  test("are one again when the chat opens anew", () => {
    const kept = after(...through).entries.flatMap((entry) =>
      entry.type === "card" ? [entry] : []
    )
    const restored = (id: string | null) =>
      after({ type: "restore", cards: kept, full: id })
    expect(cards(restored(null))).toEqual([["two", false]])
    const log = chatLog(restored("two"), opens("three", "bills"))
    expect(chatLog(log, back("one")).full).toBe("one")
  })

  test("a card that opens by itself does not take one that Back returns to", () => {
    const log = after(
      opens("list", "waiting", full),
      opens("one", "waiting"),
      opens("new", "waiting", { unasked: true }),
      opens("newer", "waiting", { unasked: true })
    )
    expect(chatLog(log, back("list")).full).toBe("list")
    expect(cards(chatLog(log, back(null)))).toContainEqual(["newer", false])
  })
})

describe("a card that opens by itself while the owner is in another", () => {
  const quietly = { unasked: true, elsewhere: true }

  test("is announced, and nothing scrolls, folds or takes the hand", () => {
    const before = after(
      opens("1", "waiting"),
      opens("2", "bills"),
      opens("3", "waiting"),
      opens("4", "bills")
    )
    const log = chatLog(before, opens("5", "waiting", quietly))
    expect(cards(log)).toEqual([...cards(before), ["5", false]])
    expect([log.show, log.active, log.still]).toEqual([before.show, "4", true])
    expect(announcedCard(log)?.id).toBe("5")
  })

  test("so is one that opens behind what is full size", () => {
    const log = after(
      opens("1", "bills", { full: true }),
      opens("2", "waiting", { unasked: true })
    )
    expect(log.show).toEqual({ id: "1", focus: "1" })
    expect(announcedCard(log)?.id).toBe("2")
  })

  test("going to it shows it with the keyboard and leaves one of its kind open", () => {
    const log = after(
      opens("1", "waiting"),
      opens("2", "bills"),
      opens("3", "waiting", quietly),
      { type: "go" }
    )
    expect(cards(log)).toEqual([
      ["1", true],
      ["2", false],
      ["3", false],
    ])
    expect([log.show, log.active, log.still]).toEqual([
      { id: "3", focus: "3" },
      "3",
      false,
    ])
    expect(announcedCard(log)).toBeUndefined()
  })

  test("touching it is having gone there, and touching another is not", () => {
    const log = after(opens("1", "bills"), opens("2", "waiting", quietly))
    expect(announcedCard(chatLog(log, { type: "touch", id: "1" }))?.id).toBe(
      "2"
    )
    const there = chatLog(log, { type: "touch", id: "2" })
    expect(announcedCard(there)).toBeUndefined()
    // The page still does not jump to its end.
    expect(there.still).toBe(true)
  })

  test("it is not announced in another conversation, and is when the owner is back", () => {
    const away = after(opens("1", "bills"), opens("2", "waiting", quietly), {
      type: "thread",
      id: "lease",
    })
    expect(announcedCard(away)).toBeUndefined()
    expect(
      announcedCard(chatLog(away, { type: "thread", id: "main" }))?.id
    ).toBe("2")
  })

  test("a new question follows its answer again", () => {
    const log = after(opens("1", "bills"), opens("2", "waiting", quietly), {
      type: "turn",
      id: "3",
      asked: { askId: "a3", askedAt: 0 },
      turn: { status: "running", question: "When?" },
    })
    expect(log.still).toBe(false)
  })
})

describe("a card with something not saved", () => {
  const edited: ChatAction[] = [
    opens("1", "bills", { params: { entity: "7" } }),
    { type: "unsaved", id: "1", unsaved: true },
  ]

  test.each<[string, Parameters<typeof opens>[2]]>([
    ["the owner", { params: { entity: "8" } }],
    ["an answer", { params: { entity: "8" }, unasked: true }],
    ["the owner, full size", { params: { entity: "8" }, full: true }],
  ])("stays open when %s opens another of its kind", (_who, over) => {
    const log = after(...edited, opens("2", "bills", over))
    expect(cards(log)).toEqual([
      ["1", false],
      ["2", false],
    ])
  })

  test("comes to the end itself when it is asked for again", () => {
    const log = after(
      ...edited,
      opens("2", "waiting"),
      opens("3", "bills", { params: {} })
    )
    expect(cards(log)).toEqual([
      ["2", false],
      ["1", false],
    ])
    expect([log.active, log.show]).toEqual(["1", { id: "1", focus: "1" }])
  })

  test("grows, with what is in it, when it is asked for full size", () => {
    const log = after(
      ...edited,
      opens("2", "waiting"),
      opens("3", "bills", { params: {}, full: true })
    )
    expect(log.full).toBe("1")
  })

  test("folds like any other once it is saved", () => {
    const log = after(
      ...edited,
      { type: "unsaved", id: "1", unsaved: false },
      opens("2", "waiting"),
      opens("3", "bills")
    )
    expect(cards(log)[0]).toEqual(["1", true])
  })
})

describe("the way back to where the owner is", () => {
  const lease: ChatAction = { type: "thread", id: "lease" }
  test.each<[string, ChatAction[], string]>([
    ["nothing open", [], "/"],
    ["a card", [opens("1", "bills")], "/?open=bills&intent=1"],
    [
      "one full size",
      [opens("1", "bills", { full: true })],
      "/?open=bills&intent=1&full=1",
    ],
    [
      "the card in hand, not the newest",
      [opens("1", "bills"), opens("2", "waiting"), { type: "touch", id: "1" }],
      "/?open=bills&intent=1",
    ],
    ["another conversation", [opens("1", "bills"), lease], "/?thread=lease"],
    [
      "a card there",
      [lease, opens("1", "bills")],
      "/?thread=lease&open=bills&intent=1",
    ],
  ])("%s", (_where, actions, href) => {
    expect(placeHref(after(...actions), "main")).toBe(href)
  })
})

describe("the answer to a question that was stopped", () => {
  const turn = (id: string, status: "running" | "error"): ChatAction => ({
    type: "turn",
    id,
    asked: { askId: `a${id}`, askedAt: 0 },
    turn:
      status === "running"
        ? { status, question: id }
        : { status, question: id, reason: "other" },
  })
  const order = (log: ChatLog) => log.entries.map((entry) => entry.id)

  test("goes before the question asked since, which stays the latest", () => {
    const log = after(
      turn("1", "running"),
      { type: "drop-turn", id: "1" },
      turn("2", "running"),
      turn("1", "error")
    )
    expect(order(log)).toEqual(["1", "2"])
  })

  test("goes before one answered since too, and several keep the order they were asked in", () => {
    expect(
      order(after(turn("3", "error"), turn("2", "error"), turn("1", "error")))
    ).toEqual(["1", "2", "3"])
  })

  test("goes last, where it is seen, when nothing was asked since", () => {
    expect(order(after(opens("2", "bills"), turn("1", "error")))).toEqual([
      "2",
      "1",
    ])
  })
})
