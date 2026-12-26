import { describe, expect, it } from "vitest"
import { confirmFor, KIND_ACCESS, mostAct } from "./model"
import { plainView, summaryCap, viewItem, whoShown } from "./view"
import type { AccessItem } from "./view"

const item: AccessItem = {
  id: "m1",
  who: "Greenhouse Supply",
  names: ["Dana Whitlock"],
  when: "2027-01-05T10:00:00Z",
  about: "Inspection for Dana",
  text: "The inspection is on Tuesday. Dana will meet you.",
  summary: "The inspection is on Tuesday and Dana will be there.",
}
const words = { terms: { health: ["surgery"] }, flags: ["project \\d+"] }
const shown = (
  see: number,
  change: Partial<AccessItem> = {},
  hide: Parameters<typeof viewItem>[1]["hide"] = []
) => {
  const view = viewItem({ ...item, ...change }, { see, hide }, words)
  return view === undefined || view === "count" ? view : plainView(view)
}

describe("viewItem along the scale", () => {
  it("gives nothing, then only that it is there", () => {
    expect(shown(0)).toBeUndefined()
    expect(shown(10)).toBe("count")
  })

  it("gives who and when, then what about, then a summary, then every word", () => {
    const who = {
      id: "m1",
      who: "Greenhouse Supply",
      when: "2027-01-05T10:00:00Z",
    }
    expect(shown(20)).toEqual(who)
    expect(shown(29)).toEqual({ ...who, about: "Inspection for Dana" })
    expect(shown(95)).toEqual({
      ...who,
      about: "Inspection for Dana",
      text: item.summary,
      summarized: true,
    })
    expect(shown(96)).toEqual({
      ...who,
      about: "Inspection for Dana",
      text: item.text,
    })
  })

  it("invariant: never gives the text itself in place of a summary that is missing", () => {
    const bare: AccessItem = { ...item }
    delete bare.summary
    const view = viewItem(bare, { see: 60, hide: [] }, words)
    expect(JSON.stringify(view)).not.toContain("meet you")
  })

  it("cuts a summary that is longer than this point on the scale allows", () => {
    const long = "word ".repeat(400)
    const view = shown(30, { text: long, summary: long })
    expect(view).toMatchObject({ text: long.slice(0, 333) })
  })

  it("measures a summary against the length of a text that is not here", () => {
    const bare: AccessItem = { ...item, summary: "word ".repeat(100) }
    delete bare.text
    expect(
      viewItem({ ...bare, length: 3_000 }, { see: 30, hide: [] }, words)
    ).toMatchObject({ text: [{ text: "word ".repeat(100) }] })
    expect(
      viewItem({ ...bare, length: 900 }, { see: 30, hide: [] }, words)
    ).toMatchObject({ text: [{ text: "word ".repeat(30) }] })
  })

  it("invariant: hides a code that only the subject calls one", () => {
    expect(
      shown(100, {
        about: "Your sign-in code",
        text: "Here it is.\nSoon.\n4829",
      })
    ).toMatchObject({ text: "Here it is.\nSoon.\n[hidden]" })
  })

  it("invariant: hides a code that only the mail it answers asks for, and never shows that mail", () => {
    const reply = {
      about: "Re: Saturday",
      text: "4821, see you there.",
      summary: "It gives 4821.",
      answers: "What is the gate code?",
    }
    for (const see of [25, 60, 100]) {
      const view = JSON.stringify(shown(see, reply))
      expect(view).toContain("Saturday")
      expect(view).not.toMatch(/4821|gate code/u)
    }
    expect(JSON.stringify(shown(100, { ...reply, answers: "" }))).toContain(
      "4821"
    )
  })

  it("invariant: hides a password in the subject that only the text calls one", () => {
    const change = {
      about: "Re: velvetharbor for the cabin",
      text: "The wifi password is velvetharbor.",
      summary: "It gives the wifi password, velvetharbor.",
    }
    for (const see of [20, 25, 60, 100])
      expect(JSON.stringify(shown(see, change))).not.toContain("velvetharbor")
  })

  it("invariant: cutting a summary never leaves a code without the words that hide it", () => {
    const summary = `${"a ".repeat(37)}482913 is your sign-in code`
    const view = shown(30, { text: summary, summary })
    expect(JSON.stringify(view)).not.toContain("4829")
  })

  it("hides names in every field", () => {
    expect(shown(96, {}, ["people"])).toEqual({
      id: "m1",
      who: "[hidden]",
      when: "2027-01-05T10:00:00Z",
      about: "Inspection for [hidden]",
      text: "The inspection is on Tuesday. [hidden] will meet you.",
    })
  })

  it.each([
    ["the model marked it", { sensitive: true }],
    [
      "invisible characters break the word up",
      { about: "Notes on sur\u200Bgery" },
    ],
    ["its subject names one", { about: "After the surgery" }],
  ])("withholds a sensitive item whole when %s", (_, change) => {
    expect(shown(100, change, ["sensitive"])).toEqual({
      id: "m1",
      withheld: true,
    })
    expect(shown(100, change)).toHaveProperty("text")
  })
})

describe("who an item is from where people are hidden", () => {
  const viewed = (
    change: Partial<AccessItem>,
    shownNames: string[] = [],
    hide: Parameters<typeof viewItem>[1]["hide"] = ["people", "contact"]
  ) => {
    const view = viewItem(
      { ...item, ...change },
      { see: 20, hide },
      {
        ...words,
        shown: shownNames,
        letters: "KQR",
      }
    )
    return view === undefined || view === "count" ? view : plainView(view)
  }

  it("is what stands for them, when somebody said what that is", () => {
    const whoAs = [
      { hidden: "people" as const, as: "[Person KQR26]" },
      { text: ", Avery Quinn" },
    ]
    expect(viewed({ whoAs })).toMatchObject({
      who: "[Person KQR26], Avery Quinn",
    })
    expect(viewed({ whoAs }, [], [])).toMatchObject({
      who: "Greenhouse Supply",
    })
  })

  it("invariant: a name that shows does not bring a number or a stand-in of its own along", () => {
    const whoAs = [{ text: "Avery Quinn 202-555-0142 [Person KQR31]" }]
    expect(viewed({ whoAs })).toMatchObject({
      who: "Avery Quinn [hidden]",
    })
  })

  it("is a listed name that the text of it holds, and nothing else of that", () => {
    const who = "SQ *BLUE HERON MARINA 4471"
    expect(viewed({ who }, ["Blue Heron Marina"])).toMatchObject({
      who: "[hidden]BLUE HERON MARINA[hidden]",
    })
    expect(viewed({ who })).toMatchObject({ who: "[hidden]" })
  })
})

describe("whoShown", () => {
  const rules = {
    edition: 1,
    dial: 0,
    lines: [],
    groups: [
      {
        id: "dana",
        kind: "person" as const,
        name: "Dana W",
        match: ["dana@yard.example"],
        about: "",
        areas: [],
        showName: true as const,
      },
    ],
  }
  const people = [
    { address: "dana@yard.example", who: true as const },
    { address: "avery@yard.example", name: "Avery Quinn", who: true as const },
    { address: "rowan@yard.example", name: "Rowan Hale" },
  ]

  it("is hidden where eido is sure of nobody", () => {
    expect(whoShown([rules], [])).toEqual([{ hidden: "people" }])
    expect(whoShown([rules], people.slice(2))).toEqual([{ hidden: "people" }])
  })

  it("names the listed ones, by the owner's name for them where they have none", () => {
    const standIn = ({ name = "" }) => `<${name}>`
    expect(whoShown([rules], people, standIn)).toEqual([
      { text: "Dana W" },
      { text: ", " },
      { hidden: "people", as: "<Avery Quinn>" },
    ])
    expect(whoShown([], people)).toEqual([
      { hidden: "people" },
      { text: ", " },
      { hidden: "people" },
    ])
  })
})

describe("summaryCap", () => {
  it("grows without steps along the summary part of the scale", () => {
    const caps = Array.from({ length: 66 }, (_, i) => summaryCap(30 + i, 2_000))
    expect(caps.every((cap, i) => i === 0 || cap > (caps[i - 1] ?? 0))).toBe(
      true
    )
    expect([caps[0], caps.at(-1)]).toEqual([333, 1778])
  })

  it("is nothing outside it", () => {
    expect([summaryCap(29, 2_000), summaryCap(96, 2_000)]).toEqual([0, 0])
  })
})

describe("what the owner calls sensitive", () => {
  const about = (title: string) => shown(100, { about: title }, ["sensitive"])

  it("invariant: withholds an item by their own pattern as by their word", () => {
    const withheld = { id: "m1", withheld: true }
    expect(about("Before the surgery")).toEqual(withheld)
    expect(about("PROJECT 47")).toEqual(withheld)
    expect(shown(100, { who: "Project 47 Ltd" }, ["sensitive"])).toEqual(
      withheld
    )
    expect(about("The projects")).toHaveProperty("about", "The projects")
  })

  it("invariant: hides the sentence that their pattern finds", () => {
    expect(
      shown(100, { text: "It is dry. See project 47 there. Bye." }, [
        "sensitive",
      ])
    ).toHaveProperty("text", "It is dry. [hidden] Bye.")
  })
})

it("invariant: hides a password that something else gave away, in any case and in every part", () => {
  const view = viewItem(
    {
      id: "m1",
      about: "Re: velvetharbor",
      text: "Is Velvetharbor for guests?",
    },
    { see: 100, hide: [] },
    { ...words, given: ["velvetharbor"] }
  )
  if (typeof view !== "object") throw new Error("no view")
  expect(plainView(view)).toEqual({
    id: "m1",
    about: "Re: [hidden]",
    text: "Is [hidden] for guests?",
  })
})

describe("how a step is confirmed", () => {
  it("invariant: everything others see, or that cannot be undone, is signed", () => {
    for (const kind of [
      "email.send",
      "email.reply",
      "email.forward",
      "email.trash",
      "messages.send",
      "calendar.create",
      "calendar.edit",
      "calendar.delete",
      "apple.event_create",
      "file.delete",
    ])
      expect(confirmFor(kind, false), kind).toBe("passkey")
  })

  it("takes a tap for a to-do, whatever its text says", () => {
    expect(confirmFor("things.complete_todo", false)).toBe("tap")
    expect(confirmFor("things.complete_todo", true)).toBe("tap")
  })

  it("invariant: signs anything else whose material tried to give orders", () => {
    for (const [kind, access] of Object.entries(KIND_ACCESS))
      if (access.area !== "todos")
        expect(confirmFor(kind, true), kind).toBe("passkey")
  })

  it("signs a kind it does not know", () => {
    expect(confirmFor("bank.transfer", false)).toBe("passkey")
  })

  it("invariant: the assistant runs nothing unasked but to-dos and emails that pass the checks", () => {
    expect(
      Object.entries(KIND_ACCESS).flatMap(([kind, access]) =>
        access.unasked["claude"] === undefined
          ? []
          : [[kind, access.unasked["claude"]]]
      )
    ).toEqual([
      ["email.send", "rules"],
      ["things.add_todo", "runs"],
      ["things.update_todo", "runs"],
      ["things.schedule_todo", "runs"],
      ["things.complete_todo", "runs"],
      ["things.cancel_todo", "runs"],
      ["things.add_project", "runs"],
    ])
  })

  it("knows the most each party can be allowed", () => {
    expect(mostAct("claude", "calendar")).toBe(1)
    expect(mostAct("claude", "texts")).toBe(1)
    expect(mostAct("claude", "money")).toBe(0)
    expect(mostAct("claude", "docs")).toBe(0)
    expect(mostAct("claude", "todos")).toBe(2)
    expect(mostAct("eido", "texts")).toBe(1)
    expect(mostAct("eido", "calendar")).toBe(2)
  })
})
