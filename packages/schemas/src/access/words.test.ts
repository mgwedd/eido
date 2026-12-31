import { describe, expect, it } from "vitest"
import type { AccessHide, GateAccessGroup } from "../generated/types"
import { groupAreas } from "./decide"
import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  dialLevel,
  KIND_ACCESS,
  LEAST_TO_ASK,
  mostAct,
} from "./model"
import {
  actInWords,
  actTip,
  actShort,
  actWords,
  hideInWords,
  levelWords,
  repliesSentence,
  ruleSentence,
  shortLevelWords,
  seeWords,
  sentenceText,
  thingWords,
} from "./words"

const group = (
  id: string,
  kind: GateAccessGroup["kind"],
  name: string,
  areas: GateAccessGroup["areas"] = []
): GateAccessGroup => ({ id, kind, name, match: [], about: "", areas })
const groups = [
  group("garden", "topic", "Garden", ["email", "docs"]),
  group("health", "topic", "Health", [...ACCESS_AREAS]),
  group(
    "seedlings",
    "topic",
    "Seedlings",
    ACCESS_AREAS.filter((area) => area !== "memories")
  ),
  group("known", "sender", "Any business I’ve written to"),
  group("nursery", "company", "Green Thumb Nursery"),
]
const say = (
  thing: string,
  rest: Partial<Parameters<typeof ruleSentence>[0]> = {}
) =>
  sentenceText(
    ruleSentence(
      { party: "claude", thing, see: 45, hide: ["numbers"], act: 1, ...rest },
      groups
    )
  )

describe("ruleSentence", () => {
  it("says when an AI model is asked, and never that it may change something", () => {
    const say = (when?: "fails" | "first" | "only", see = 100) =>
      sentenceText(
        ruleSentence(
          {
            party: "anthropic",
            thing: "area:email",
            see,
            hide: ["numbers"],
            act: 0,
            ...(when === undefined ? {} : { when }),
          },
          []
        )
      )
    expect(say()).toBe(
      "Anthropic gets every word of email about any topic from anyone, with account numbers hidden, and eido asks it only when my Mac’s answer isn’t good enough."
    )
    expect(say("fails")).toBe(say())
    expect(say("first")).toMatch(/before my Mac, which answers if it can’t\.$/)
    expect(say("only")).toMatch(/in place of my Mac\.$/)
    expect(say("first", 0)).toBe(
      "Anthropic gets nothing from email about any topic from anyone."
    )
  })

  it("never says that a model which gets only a count is asked", () => {
    const parts = (see: number) =>
      ruleSentence(
        {
          party: "openai",
          thing: "area:email",
          see,
          hide: [],
          act: 0,
          when: "only",
        },
        []
      )
    const count = parts(LEAST_TO_ASK - 1)
    expect(sentenceText(count)).toBe(
      "OpenAI gets only a count of email about any topic from anyone, with nothing else hidden, and eido doesn’t ask it."
    )
    expect(count.some((part) => "blank" in part && part.blank === "when")).toBe(
      false
    )
    expect(sentenceText(parts(LEAST_TO_ASK))).toMatch(
      /and eido asks it in place of my Mac\.$/
    )
  })

  it.each([
    [
      "area:email",
      {},
      "Claude gets a short summary of email about any topic from anyone, with account numbers hidden, and asks before every change.",
    ],
    [
      "group:email/garden+known",
      { see: 100, hide: [], act: 2 as const },
      "Claude gets every word of email that looks to be about Garden from any business I’ve written to, with nothing else hidden, and sends without asking to businesses you’ve emailed before, and asks for the rest.",
    ],
    [
      "group:nursery",
      { see: 0, hide: [], act: 0 as const },
      "Claude gets nothing from email and texts about any topic from Green Thumb Nursery, and may change nothing.",
    ],
    [
      "group:email/nursery",
      { act: 2 as const },
      "Claude gets a short summary of email about any topic from Green Thumb Nursery, with account numbers hidden, and sends to them without asking, and asks for the rest.",
    ],
    [
      "group:garden",
      { see: 100 },
      "Claude gets every word of email and documents that looks to be about Garden from anyone, with account numbers hidden, and asks before every change.",
    ],
    [
      "group:health",
      { act: 2 as const },
      "Claude gets a short summary of anything that looks to be about Health from anyone, with account numbers hidden, and makes some changes without asking, and asks for the rest.",
    ],
    [
      "group:seedlings",
      {},
      "Claude gets a short summary of anything but memories that looks to be about Seedlings from anyone, with account numbers hidden, and asks before every change.",
    ],
    [
      "area:memories",
      { see: 25 },
      "Claude gets the date and a few words of memories about any topic, with account numbers hidden.",
    ],
    [
      "area:texts",
      { see: 25 },
      "Claude gets who, when and the gist of texts about any topic from anyone, with account numbers hidden, and asks before every change.",
    ],
    [
      "area:money",
      { hide: ["numbers", "contact", "amounts"] as const },
      "Claude gets a short summary of money about any topic, with account numbers, contact details and amounts hidden.",
    ],
    [
      "item:docs:a:b",
      { see: 100 },
      "Claude gets every word of documents, for this one item only, with account numbers hidden.",
    ],
    [
      "area:texts",
      { party: "eido" },
      "eido works on texts about any topic from anyone, and asks before every change.",
    ],
  ])("says %s", (thing, rest, sentence) => {
    expect(say(thing, rest)).toBe(sentence)
  })

  it("marks a blank left empty, because clearing one widens the rule", () => {
    const empty = (thing: string) =>
      ruleSentence(
        { party: "claude", thing, see: 45, hide: ["numbers"], act: 1 },
        groups
      ).flatMap((part) =>
        "blank" in part && part.empty === true ? [part.blank] : []
      )
    expect(empty("area:email")).toEqual(["topic", "who"])
    // An event can have guests eido was never written to, and a file has no sender at all.
    expect(empty("area:calendar")).toEqual(["topic", "who"])
    expect(empty("area:docs")).toEqual(["topic"])
    // Garden is looked for in two areas only. Health and a company can go no wider than they do.
    expect(empty("group:garden+known")).toEqual([])
    expect(empty("group:health")).toEqual(["area", "who"])
    expect(empty("group:nursery")).toEqual(["area", "topic"])
  })

  it("says each of the dial's defaults the same way as a rule someone drew", () => {
    const level = dialLevel({ edition: 1, dial: 3 }, "todos", "claude")
    expect(say("area:todos", { ...level, hide: [...level.hide] })).toBe(
      "Claude gets every word of to-dos about any topic, with account numbers and sensitive subjects hidden, and changes to-dos without asking, and asks before it changes a reminder."
    )
    for (const area of ACCESS_AREAS)
      expect(
        say(`area:${area}`, {
          ...dialLevel({ edition: 1, dial: 4 }, area, "claude"),
        })
      ).toMatch(/^Claude gets .+\.$/)
  })
})

describe("where a group counts", () => {
  it("is only where eido knows who an item is from, but for a topic", () => {
    expect(groupAreas(group("a", "person", "A"))).toEqual(["email", "texts"])
    expect(groupAreas(group("a", "company", "A", ["docs", "texts"]))).toEqual([
      "texts",
    ])
    // An event with guests may be anyone's, so a kind anybody can be closes there too.
    expect(
      groupAreas({ kind: "sender", match: ["written"], areas: [] })
    ).toEqual(["email", "texts"])
    expect(groupAreas({ kind: "sender", match: ["new"], areas: [] })).toEqual([
      "email",
      "texts",
      "calendar",
    ])
    expect(groupAreas(group("a", "topic", "A"))).toEqual([])
  })

  it("says so when that is nowhere", () => {
    expect(
      sentenceText(
        ruleSentence(
          { party: "claude", thing: "group:a", see: 5, hide: [], act: 0 },
          [group("a", "company", "A", ["docs"])]
        )
      )
    ).toContain("of nowhere yet about")
  })
})

describe("what a party may do", () => {
  it("has words of its own wherever something runs without asking", () => {
    const does = (party: string) =>
      ACCESS_AREAS.filter((area) => mostAct(party, area) === 2).map((area) =>
        actInWords(party, area, 2)
      )
    expect(does("claude")).toHaveLength(2)
    expect(does("eido")).toHaveLength(4)
    expect(
      [...does("claude"), ...does("eido")].filter((words) =>
        words.startsWith("makes some changes")
      )
    ).toEqual([])
  })

  it("never says that something runs which the code makes ask", () => {
    const runs = (party: string, area: string) =>
      Object.entries(KIND_ACCESS)
        .filter(
          ([, one]) => one.area === area && one.unasked[party] !== undefined
        )
        .map(([kind]) => kind)
    expect(runs("claude", "email")).toEqual(["email.send"])
    expect(
      runs("claude", "todos").every((kind) => /^things\./.test(kind))
    ).toBe(true)
    expect(runs("eido", "email")).toEqual([
      "email.draft",
      "email.label",
      "email.archive",
      "email.markRead",
    ])
    expect(runs("eido", "docs")).toEqual([
      "file.create",
      "file.rename",
      "file.move",
    ])
    expect(runs("eido", "todos")).toEqual(["things.add_todo"])
  })

  it("keeps the limits for a tooltip", () => {
    expect(actTip("claude", "email")).toMatch(/^At most 10 emails a day/)
    expect(actTip("claude", "money")).toBeUndefined()
    expect(actTip("someone", "email")).toBeUndefined()
    expect(actWords("claude", "money", 0)).toBe("Change nothing")
  })
})

describe("short words", () => {
  it.each([
    [0, "Nothing"],
    [5, "Only a count"],
    [20, "Only who and when"],
    [29, "Who, when and the subject"],
    [54, "A short summary"],
    [79, "A summary"],
    [95, "Most"],
    [96, "Every word"],
  ])("says %s as %s", (see, words) => {
    expect(seeWords(see)).toBe(words)
  })

  it("has words of its own for texts, and says of no area that a count gives times", () => {
    for (const see of [1, 5, 10])
      expect(seeWords(see, "calendar")).toBe("Only a count")
    expect(seeWords(25, "texts")).toBe("Who, when and the gist")
  })

  it("says a level in a few words", () => {
    expect(levelWords({ see: 45, act: 1 })).toBe("A short summary · asks first")
    expect(levelWords({ see: 0, act: 2 })).toBe("Nothing · some without asking")
    expect(levelWords({ see: 0, act: 0 })).toBe("Nothing")
    expect([actShort(0), actShort(1), actShort(2)]).toEqual([
      "Nothing",
      "Asks first",
      "Some without asking",
    ])
  })

  it.each([
    [0, 0, "Nothing"],
    [0, 1, "Asks"],
    [0, 2, "Some unasked"],
    [5, 0, "Count"],
    [15, 1, "Who and when"],
    [25, 1, "Who, when, what"],
    [45, 1, "Short summary"],
    [60, 0, "Summary"],
    [85, 1, "Most"],
    [100, 1, "Every word"],
    [100, 2, "Some unasked · every word"],
  ] as const)("says see %i and act %i on a small node", (see, act, words) => {
    expect(shortLevelWords({ see, act })).toBe(words)
  })

  it("ends a list with one that has an and of its own without a second one", () => {
    expect(hideInWords(ACCESS_HIDES)).toBe(
      "account numbers, sensitive subjects, contact details, amounts, names, places and dates"
    )
    expect(hideInWords(["amounts", "numbers"])).toBe(
      "account numbers and amounts"
    )
  })
})

describe("words", () => {
  const group = (rest: Partial<GateAccessGroup>): GateAccessGroup => ({
    id: "bank",
    kind: "company",
    name: "The bank",
    match: ["bank.example"],
    about: "",
    areas: [],
    ...rest,
  })
  const groups = [
    group({}),
    group({ id: "boats", kind: "topic", name: "Boats", match: [] }),
    group({ id: "new", kind: "sender", name: "Someone new" }),
  ]

  it.each([
    ["dial", "the main dial"],
    ["area:docs", "your rule for documents"],
    ["item:email", "your rule for one item in email"],
    ["item:email:message-1", "your rule for one item in email"],
    ["group:bank", "your rule for The bank"],
    ["group:email/bank", "your rule for The bank in email"],
    ["group:email/boats+new", "your rule for Boats from someone new in email"],
    ["group:gone", "an earlier rule"],
    ["group:boats+gone", "an earlier rule"],
    ["area:elsewhere", "an earlier rule"],
  ])("name what decided, %s, as %s", (thing, words) => {
    expect(thingWords(thing, groups)).toBe(words)
  })
})

describe("repliesSentence", () => {
  it.each([
    [0, ["numbers"], "Claude gets nothing from the replies."],
    [
      5,
      ["numbers"],
      "Claude gets only a count of the replies, for 30 days after it is sent.",
    ],
    [
      25,
      ["people"],
      "Claude gets who, when and the subject of the replies, for 30 days after it is sent, with names hidden.",
    ],
    [
      45,
      ["amounts", "numbers"],
      "Claude gets a short summary of the replies, for 30 days after it is sent, with account numbers and amounts hidden.",
    ],
    [
      100,
      [],
      "Claude gets every word of the replies, for 30 days after it is sent.",
    ],
  ] satisfies [number, AccessHide[], string][])(
    "says %i as a rule would",
    (see, hide, words) => {
      expect(
        repliesSentence("claude", { see, hide }, "for 30 days after it is sent")
      ).toBe(words)
    }
  )
})
