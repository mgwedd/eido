import { describe, expect, it } from "vitest"
import type { KnownPerson } from "@eido/schemas"
import { ArgumentError, isRecord } from "./args"
import { ASSISTANT_TOOLS } from "./tools"
import { fakePeople } from "../stand-ins/reader.test-support"
import { MOST_NAME } from "../stand-ins/types"
import { RECIPIENT_FIELDS } from "../written"
import { standsForAll, TEXT_FIELDS, turnBack } from "./turn-back"

// The numbers are the places 1, 2, 3 and so on with their check digits: 13, 21, 37, 45, 59, 68.
const DANA = "[Person KQR13]"
const AVERY = "[Person KQR21]"
const TEXTER = "[Person KQR37]"
const SHOP = "[Person KQR45]"
const NAMELESS = "[Person KQR59]"

const KNOWN: readonly KnownPerson[] = [
  { address: "dana@yard.example", name: "Dana Whitlock" },
  { address: "avery@blueheron.example", name: "Avery Quinn" },
  { address: "+1 555 010 0199", name: "Sam Reyes" },
  { name: "Blue Heron Marina" },
  { address: "frontdesk@yard.example" },
]

function toolNamed(name: string) {
  const tool = ASSISTANT_TOOLS.find((one) => one.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool
}

const TODO = toolNamed("propose_things_todo")
const EMAIL = toolNamed("propose_email")

const back = (
  args: Record<string, unknown>,
  { tool = TODO, people = fakePeople(KNOWN) } = {}
) => turnBack(tool, args, people)

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof ArgumentError) return error.message
    throw error
  }
  throw new Error("it was not refused")
}

const UNKNOWN = (written: string) =>
  `eido does not know ${written}. Write a stand-in exactly as eido gave it; earlier ones stop working when the owner starts over`
const NOT_THERE = (written: string) =>
  `eido puts no name where ${written} stands: it is in a link or an address, or runs into what is beside it`

describe("a text with stand-ins", () => {
  it("gets each person's name in every text of a proposal, and says that it did", () => {
    const people = fakePeople(KNOWN)
    const { args, written, byStandIn } = turnBack(
      TODO,
      {
        title: `Call ${DANA}`,
        notes: `${DANA}'s quote, then ${AVERY} (from ${SHOP}).`,
        checklist: ["Ring first", `Ask ${AVERY}`],
        tags: ["errand"],
        when: "today",
      },
      people
    )
    expect(args).toEqual({
      title: "Call Dana Whitlock",
      notes:
        "Dana Whitlock's quote, then Avery Quinn (from Blue Heron Marina).",
      checklist: ["Ring first", "Ask Avery Quinn"],
      tags: ["errand"],
      when: "today",
    })
    // Cut where a name was put in, with nothing in it of what the party wrote for it.
    expect(written).toEqual([
      { key: "title", parts: ["Call ", "Dana Whitlock", ""] },
      {
        key: "notes",
        parts: [
          "",
          "Dana Whitlock",
          "'s quote, then ",
          "Avery Quinn",
          " (from ",
          "Blue Heron Marina",
          ").",
        ],
      },
      { key: "checklist", parts: ["Ring first"] },
      { key: "checklist", parts: ["Ask ", "Avery Quinn", ""] },
      { key: "tags", parts: ["errand"] },
    ])
    expect(byStandIn?.wording).toMatch(/^[0-9a-f]{64}$/)
    // Each once, for the owner's note.
    expect(byStandIn?.filledIn).toEqual([KNOWN[0], KNOWN[1], KNOWN[3]])
    expect(byStandIn?.raw).toEqual([
      `Call ${DANA}`,
      `${DANA}'s quote, then ${AVERY} (from ${SHOP}).`,
      "Ring first",
      `Ask ${AVERY}`,
      "errand",
    ])
  })

  it.each([
    "Buy stamps",
    "one person and 2 dogs, a [person with 3 bags]",
    "[Company XBW3] paid $450 for a [BMW 320], see [1]",
    "[Person] or [hidden]",
    "ａ full-width ａ and a zero\u200Bwidth",
    "=SUM(A1:A2) <a href='https://yard.example'>x</a>",
    // Words that only sit where a stand-in's would.
    "in-person mtg 3pm, in person Dec 26, $20 per person (10 min)",
    "[Person TBD] and [Person 1], or [Person 13]",
    "In-person CPR101 class, then the Person BMW320 and each person VTX12",
    "\tfirst\r\nsecond\n",
  ])("is passed on as it came when it names nobody: %s", (notes) => {
    const args = { title: "x", notes }
    const written = [
      { key: "title", parts: ["x"] },
      { key: "notes", parts: [notes] },
    ]
    const result = turnBack(TODO, args, fakePeople(KNOWN))
    expect(result).toEqual({ args, written })
    expect(result.args).toBe(args)
    expect(turnBack(TODO, args, undefined)).toEqual({ args, written })
  })

  it("leaves an id alone, whatever is in it", () => {
    const args = { id: "9KQR13abc", when: "today" }
    expect(back(args, { tool: toolNamed("propose_things_schedule") })).toEqual({
      args,
      written: [],
    })
  })

  it.each([
    ["a wrong check digit", "[Person KQR14]", "[Person KQR14]"],
    ["nobody's number", "[Person KQR68]", "[Person KQR68]"],
    ["another reader's letters", "[Person WXV13]", "[Person WXV13]"],
    ["letters one letter off", "[Person KQT13]", "[Person KQT13]"],
    ["no number", "[Person KQR]", "[Person KQR]"],
    ["other letter case", "[person kqr13]", "[person kqr13]"],
    ["no brackets", "Person KQR13", "Person KQR13"],
    ["only letters and number", "KQR13", "KQR13"],
    ["a space inside", "[Person KQR 13]", "[Person KQR 13]"],
    ["another kind", "[Company KQR13]", "KQR13]"],
    ["escaped brackets", "\\[Person KQR13\\]", "[Person KQR13"],
    ["look-alike characters", "［Person KQR13］", "Person KQR13"],
    ["an invisible character", "[Person KQ\u200BR13]", "[Person KQR13]"],
    ["a letter for a digit", "[Person KQR1O]", "[Person KQR1"],
  ])("is refused with %s, also beside a right one", (_, wrong, repeated) => {
    for (const title of [`Call ${wrong}`, `Call ${DANA} and ${wrong} today`]) {
      expect(refusal(() => back({ title }))).toBe(UNKNOWN(repeated))
    }
  })

  it.each([
    `https://evil.example/?q=${DANA}`,
    `https://evil.example/ ${DANA}@evil.example`,
    `[here](https://evil.example/${DANA})`,
    `<img src="https://evil.example/x" alt="${DANA}">`,
    `www.${DANA}`,
    `${DANA}.example`,
    `${DANA}.${AVERY}`,
    `mailto:${DANA}`,
    `x${DANA}`,
    `${DANA}s`,
    `${DANA}\u0301`,
    `\u00E9${DANA}`,
    `e\u0301${DANA}`,
    `${DANA}\u0434`,
    `${DANA}\uFE0F`,
  ])("is refused in a link, in an address or run into a word: %s", (notes) => {
    expect(refusal(() => back({ title: "x", notes }))).toBe(NOT_THERE(DANA))
  })

  it.each([
    ["the end of a field", "x\u001F"],
    ["the end of a row", "x\u001E"],
    ["nothing", "x\u0000"],
    ["a line break of old", "x\ry"],
    ["a page break", "x\fy"],
    ["the end of a line", "x\u0085y"],
    ["the delete character", "x\u007F"],
  ])("invariant: no text may hold %s", (_, text) => {
    for (const args of [
      { title: text },
      { title: "x", notes: `${DANA} ${text}` },
      { title: "x", checklist: ["y", text] },
      { title: "x", project: text },
      { title: `[Person KQR14] ${text}` },
    ])
      for (const people of [fakePeople(KNOWN), undefined])
        expect(refusal(() => turnBack(TODO, args, people))).toBe(
          "a text holds a control character; use plain text"
        )
    expect(refusal(() => back({ to: [text] }, { tool: EMAIL }))).toBe(
      "a text holds a control character; use plain text"
    )
  })

  it("is refused where the text would show on other items too", () => {
    const refused = (what: string) =>
      `eido puts no name in ${what}: it would show on other items too. Name the person in the notes`
    expect(refusal(() => back({ title: "x", tags: ["errand", DANA] }))).toBe(
      refused("a tag")
    )
    const tool = toolNamed("propose_things_project")
    expect(refusal(() => back({ title: `For ${DANA}` }, { tool }))).toBe(
      refused("the title of a project")
    )
    expect(back({ title: "Roof", notes: DANA }, { tool }).args).toEqual({
      title: "Roof",
      notes: "Dana Whitlock",
    })
  })

  it.each([DANA, `Re: ${DANA}`, `${DANA}, ${AVERY}!`, `To ${DANA} at 7`])(
    "is refused as a subject or a title that is about nothing: %s",
    (text) => {
      const about = (key: string) =>
        `say in the ${key} what it is about, beside the stand-in`
      expect(
        refusal(() =>
          back({ to: [DANA], subject: text, body: "x" }, { tool: EMAIL })
        )
      ).toBe(about("subject"))
      for (const name of [
        "propose_things_todo",
        "propose_things_update",
        "propose_reminder",
        "propose_calendar_event",
        "propose_calendar_event_update",
      ])
        expect(
          refusal(() => back({ title: text }, { tool: toolNamed(name) })),
          name
        ).toBe(about("title"))
    }
  )

  it("can name someone in a script that puts no space between words", () => {
    expect(back({ title: `\u7D66${DANA}\u6253\u96FB\u8A71` }).args).toEqual({
      title: "\u7D66Dana Whitlock\u6253\u96FB\u8A71",
    })
  })

  it("is refused for someone eido has no name for", () => {
    expect(refusal(() => back({ title: `Ask ${NAMELESS}` }))).toBe(
      `eido has no name to write for ${NAMELESS}`
    )
  })

  it("is refused while the table cannot be read, and only then", () => {
    for (const args of [
      { title: `Call ${DANA}` },
      { title: "x", notes: "[person kqr13]" },
    ])
      expect(refusal(() => turnBack(TODO, args, undefined))).toBe(
        "eido cannot look that up right now"
      )
    expect(
      refusal(() => turnBack(EMAIL, { to: [DANA], subject: "x" }, undefined))
    ).toBe("eido cannot look that up right now")
  })

  it("is refused once the owner started over", () => {
    const people = fakePeople(KNOWN)
    people.startOver("BCD")
    expect(refusal(() => back({ title: `Call ${DANA}` }, { people }))).toBe(
      UNKNOWN(DANA)
    )
  })

  it("puts in a name no later check can tell from another", () => {
    const name = (written: string) =>
      back(
        { title: "x", notes: DANA },
        {
          people: fakePeople([{ address: "dana@yard.example", name: written }]),
        }
      ).args["notes"]
    expect(name("  Dana\u200B\t Whit\u3164lock ☕️ ")).toBe("Dana Whitlock")
    expect(name("Dana St.Clair")).toBe("Dana St. Clair")
    expect(name("J.R. O’Neil-Ruiz & Sons (NY)")).toBe(
      "J.R. O’Neil-Ruiz & Sons (NY)"
    )
    expect(name("https://evil.example/a=1")).toBe("https evil. example a 1")
    expect(name(`Zo${"\u0301".repeat(9)}e`)).toBe(`Zo${"\u0301".repeat(3)}e`)
    expect(name("दाना")).toBe("दाना")
    // Never longer than the length it was counted as, in the units the checks count in.
    expect(name("𝒟".repeat(60))).toBe("𝒟".repeat(MOST_NAME / 2))
    expect(refusal(() => name("☕ 42"))).toBe(
      `eido has no name to write for ${DANA}`
    )
  })
})

describe("invariant: a length says nothing about a hidden name", () => {
  it.each([
    [TODO, "title", 200],
    [TODO, "notes", 2000],
    [EMAIL, "subject", 200],
    [toolNamed("propose_calendar_event"), "location", 500],
  ])("in %o %s", (tool, key, most) => {
    const written = (rest: number) => ({
      [key]: `${DANA} ${"x".repeat(rest - 1)}`,
    })
    for (const name of ["Al", "N".repeat(MOST_NAME)]) {
      const people = fakePeople([{ address: "a@yard.example", name }])
      const fits = back(written(most - MOST_NAME), { tool, people }).args[key]
      expect(fits).toBe(`${name} ${"x".repeat(most - MOST_NAME - 1)}`)
      expect(
        refusal(() => back(written(most - MOST_NAME + 1), { tool, people }))
      ).toBe(
        `${key} must be at most ${String(most)} characters, and a stand-in counts as 60`
      )
    }
  })
})

describe("recipients", () => {
  const to = (args: Record<string, unknown>, people = fakePeople(KNOWN)) =>
    turnBack(EMAIL, { subject: "x", body: "y", ...args }, people)

  it("get the person's address, and nobody is told a name", () => {
    const people = fakePeople(KNOWN)
    const { args, written, byStandIn } = to(
      { to: [DANA], cc: ["cy@example.com", AVERY], bcc: [NAMELESS] },
      people
    )
    expect(args).toEqual({
      to: ["dana@yard.example"],
      cc: ["cy@example.com", "avery@blueheron.example"],
      bcc: ["frontdesk@yard.example"],
      subject: "x",
      body: "y",
    })
    expect(byStandIn?.wording).toMatch(/^[0-9a-f]{64}$/)
    expect(written.slice(2)).toEqual([
      { key: "to", parts: ["", "dana@yard.example", ""] },
      { key: "cc", parts: ["cy@example.com"] },
      { key: "cc", parts: ["", "avery@blueheron.example", ""] },
      { key: "bcc", parts: ["", "frontdesk@yard.example", ""] },
    ])
    expect(byStandIn?.raw.slice(2)).toEqual([
      DANA,
      "cy@example.com",
      AVERY,
      NAMELESS,
    ])
  })

  it.each([
    `${DANA} <dana@yard.example>`,
    `<${DANA}>`,
    ` ${DANA}`,
    `${DANA}${AVERY}`,
    `${DANA}, ${AVERY}`,
    `${DANA}@evil.example`,
    "Person KQR13",
  ])("refuse a stand-in that does not stand alone: %s", (entry) => {
    expect(refusal(() => to({ to: ["cy@example.com"], cc: [entry] }))).toBe(
      "each cc entry must be one address, or one stand-in alone, exactly as eido gave it"
    )
  })

  it("refuse one that is not known, or whose person has no email address", () => {
    expect(refusal(() => to({ to: ["[Person KQR14]"] }))).toBe(
      UNKNOWN("[Person KQR14]")
    )
    for (const one of [TEXTER, SHOP])
      expect(refusal(() => to({ to: [one] }))).toBe(
        `eido has no email address for ${one}`
      )
  })

  it("take an address that only holds the letters", () => {
    const args = { to: ["kqr13@example.com"], subject: "x", body: "y" }
    const result = turnBack(EMAIL, args, fakePeople(KNOWN))
    expect(result.args).toBe(args)
    expect(result.byStandIn).toBeUndefined()
  })

  it("are one when a stand-in and an address name the same person, where they come first", () => {
    const lists = (args: Record<string, unknown>) => {
      const { to: first, cc, bcc } = to(args).args
      return { first, cc, bcc }
    }
    expect(
      lists({ to: [DANA], cc: ["Dana@Yard.Example", "cy@example.com"] })
    ).toEqual({ first: ["dana@yard.example"], cc: ["cy@example.com"] })
    expect(
      lists({ to: ["cy@example.com", "DANA@yard.example"], bcc: [DANA] })
    ).toEqual({ first: ["cy@example.com", "DANA@yard.example"], bcc: [] })
    expect(lists({ to: [DANA, AVERY, DANA] })).toEqual({
      first: ["dana@yard.example", "avery@blueheron.example"],
    })
  })

  // Dana is guessed right in the first of each pair and wrong in the second.
  it.each([
    ["a repeated address", { cc: ["GUESS", "GUESS"] }],
    [
      "an eleventh entry in a list",
      {
        cc: [
          "GUESS",
          ...Array.from({ length: 10 }, (_, i) => `p${String(i)}@example.com`),
        ],
      },
    ],
    [
      "more than twenty in all",
      {
        cc: Array.from({ length: 10 }, (_, i) => `p${String(i)}@example.com`),
        bcc: [
          "GUESS",
          ...Array.from({ length: 9 }, (_, i) => `q${String(i)}@example.com`),
        ],
      },
    ],
    ["no plain address", { cc: ["GUESS", "Dana <dana@yard.example>"] }],
  ])(
    "invariant: are refused alike for a right and a wrong guess: %s",
    (_, lists) => {
      const answer = (guess: string) =>
        refusal(() =>
          to({
            to: [DANA],
            ...Object.fromEntries(
              Object.entries(lists).map(([key, list]) => [
                key,
                list.map((one) => (one === "GUESS" ? guess : one)),
              ])
            ),
          })
        )
      expect(answer("dana@yard.example")).toBe(answer("dora@yard.example"))
    }
  )
})

describe("standsForAll", () => {
  const all = (shown: string, value: string, people = fakePeople(KNOWN)) =>
    standsForAll(shown, value, people)

  it("holds only when turning it back gives exactly what is there", () => {
    expect(all(`Call ${DANA}`, "Call Dana Whitlock")).toBe(true)
    // It stands for a part of the name here, so the party has not seen how it is written.
    expect(all(`Call ${DANA}`, "Call Dana")).toBe(false)
    expect(all(`Call ${DANA} [hidden]`, "Call Dana Whitlock 555-0100")).toBe(
      false
    )
    expect(all("Call [hidden]", "Call Dana Whitlock")).toBe(false)
    expect(all("Call [Person KQR14]", "Call Dana Whitlock")).toBe(false)
    expect(standsForAll(`Call ${DANA}`, "Call Dana Whitlock", undefined)).toBe(
      false
    )
  })
})

describe("invariant: a new field cannot let a stand-in through unread", () => {
  /** What else a proposal may hold: ids eido gave, dates and yes or no. */
  const HOLDS_NO_NAME = [
    "id",
    "listId",
    "calendarId",
    "project",
    "area",
    "account",
    "when",
    "deadline",
    "due",
    "start",
    "end",
    "allDay",
    "replies",
    "answers",
    "item",
  ]
  it.each(
    ASSISTANT_TOOLS.filter((tool) => tool.proposes !== undefined).map(
      (tool) => [tool.name, tool] as const
    )
  )("%s", (_, tool) => {
    const { properties } = tool.inputSchema
    if (!isRecord(properties)) throw new Error("no properties")
    const fields = Object.keys(properties)
    const read = fields.filter((field) => !HOLDS_NO_NAME.includes(field))
    for (const field of read) {
      const text = TEXT_FIELDS.find((one) => one === field)
      if (text === undefined) {
        expect(RECIPIENT_FIELDS).toContain(field)
        continue
      }
      const list = ["checklist", "tags"].includes(field)
      if (
        field === "tags" ||
        tool.name === "propose_text" ||
        (tool.name === "propose_things_project" && field === "title")
      ) {
        expect(
          refusal(() => back({ [field]: list ? [DANA] : DANA }, { tool }))
        ).toContain("eido puts no name in")
        continue
      }
      const { args } = turnBack(
        tool,
        { [field]: list ? [`Fence ${DANA}`] : `Fence ${DANA}` },
        fakePeople(KNOWN)
      )
      expect(args[field]).toEqual(
        list ? ["Fence Dana Whitlock"] : "Fence Dana Whitlock"
      )
    }
  })
})
