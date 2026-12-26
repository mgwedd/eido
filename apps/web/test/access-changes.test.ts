import { describe, expect, test } from "vitest"
import {
  ACCESS_AREAS,
  accessOffers,
  type GateAccessLine,
  type GateAccessRules,
} from "@eido/schemas"
import {
  aboutWords,
  changeRows,
  dialWords,
  goneRules,
  guessWords,
  hiddenInAll,
  offerRow,
  outsideNames,
  ruleName,
} from "../lib/access/changes"
import {
  changesOf,
  removeGroup,
  saveGroup,
  stopArea,
} from "../lib/access/draft"
import {
  beforeClosing,
  stoppedWords,
  toolWords,
  waitingIn,
} from "../lib/access/extra"
import {
  accessRules,
  accessView,
  GARDEN,
  NEW,
  ROWAN,
  WRITTEN,
} from "./fixtures/access"

const rows = (saved: GateAccessRules, draft: GateAccessRules) =>
  changeRows(saved, draft, changesOf(saved, draft))
const said = (saved: GateAccessRules, draft: GateAccessRules) =>
  rows(saved, draft).map(
    ({ name, text, wider }) => `${wider ? "+" : "-"} ${name}: ${text}`
  )
const line = (
  thing: string,
  over: Partial<GateAccessLine> = {}
): GateAccessLine => ({ party: "claude", thing, ...over })
const bare = (dial = 3) => accessRules({ dial, lines: [] })

describe("what a change does, one line for each rule", () => {
  test("only the difference is said, with what there is now", () => {
    const next = {
      ...bare(),
      lines: [
        line("area:email", { see: 100, hide: ["numbers", "sensitive"] }),
        line("area:calendar", { see: 80, hide: ["numbers"] }),
        line("area:texts", { see: 0, hide: [] }),
        line("area:docs", { see: 45, hide: [...ALL] }),
        line("area:todos", { act: 1 }),
      ],
    }
    expect(said(bare(), next)).toEqual([
      "+ Email for Claude: a short summary → every word; contact details and amounts no longer hidden",
      "- Texts for Claude: who, when and the gist → nothing",
      "- Documents for Claude: names, places and dates hidden too",
      "+ Calendar for Claude: sensitive subjects no longer hidden",
      "- To-dos for Claude: asks before every change",
    ])
  })

  test("what may be done has the area's own words", () => {
    const next = {
      ...bare(1),
      lines: [
        line("area:email", { act: 2 }),
        line("area:calendar", { act: 1 }),
        line("area:todos", { act: 2 }),
        line("group:rowan-hale", { act: 2 }),
        { ...line("area:docs", { act: 0 }), party: "eido" },
      ],
    }
    expect(said(bare(1), next)).toEqual([
      "- Documents for eido: may change nothing",
      "+ Email for Claude: sends without asking to businesses you’ve emailed before, and asks for the rest",
      "+ Rowan Hale in email for Claude: sends to them without asking, and asks for the rest",
      "+ Rowan Hale in texts for Claude: may ask to make changes",
      "+ Calendar for Claude: may ask to make changes",
      "+ To-dos for Claude: changes them without asking",
    ])
  })

  test("a rule that counts in several areas is one line, with their names", () => {
    const next = {
      ...bare(0),
      lines: [line("group:garden", { see: 100, hide: [] })],
    }
    expect(said(bare(0), next)).toEqual([
      "+ Garden in email and documents for Claude: nothing → every word",
    ])
    // Someone is named only where eido can know them.
    const someone = {
      ...bare(0),
      lines: [line("group:rowan-hale", { see: 100, hide: [] })],
    }
    expect(said(bare(0), someone)).toEqual([
      "+ Rowan Hale in email and texts for Claude: nothing → every word",
    ])
  })

  test("a longer summary is not hidden behind the same words", () => {
    const at = (see: number) => ({
      ...bare(),
      lines: [line("area:email", { see, hide: [] })],
    })
    expect(said(at(35), at(50))).toEqual([
      "+ Email for Claude: a longer summary",
    ])
    expect(said(at(50), at(35))).toEqual([
      "- Email for Claude: a shorter summary",
    ])
  })

  test("a group that means more people now is an opening, and says so", () => {
    const saved = accessRules({
      lines: [line("group:rowan-hale", { see: 100, hide: [] })],
    })
    const next = saveGroup(saved, {
      ...ROWAN,
      match: ["rowan@example.com", "example.org"],
    })
    expect(said(saved, next)).toEqual([
      "+ Rowan Hale in email and texts for Claude: every word of more than before",
    ])
    const own = {
      ...saved,
      lines: [{ ...line("group:rowan-hale", { act: 1 }), party: "eido" }],
    }
    expect(
      said(own, saveGroup(own, { ...ROWAN, match: ["example.org"] }))
    ).toEqual([
      "+ Rowan Hale in email and texts for eido: asks before every change, for more than before",
    ])
  })

  test("a topic that is looked for in fewer areas is said where it no longer counts", () => {
    const saved = accessRules({
      dial: 4,
      groups: [{ ...GARDEN, areas: ["email", "texts", "docs"] }],
      lines: [line("group:garden", { see: 0, hide: [], act: 0 })],
    })
    const next = saveGroup(saved, { ...GARDEN, areas: ["texts", "docs"] })
    expect(said(saved, next)).toEqual([
      "+ Garden in email for Claude: nothing → most; sends without asking to businesses you’ve emailed before, and asks for the rest",
    ])
  })

  test("an opening with nothing different of its own says what opens", () => {
    // Rowan's rule held back what the one for the nursery gives.
    const held = accessRules({
      lines: [
        line("area:email", { see: 0, hide: [] }),
        line("area:texts", { see: 0, hide: [] }),
        line("group:rowan-hale", { see: 0, hide: [] }),
        line("group:example-nursery", { see: 100, hide: [] }),
      ],
    })
    const free = {
      ...held,
      lines: held.lines.filter(({ thing }) => thing !== "group:rowan-hale"),
    }
    expect(said(held, free)).toEqual([
      "+ Rowan Hale in email and texts for Claude: other rules let more through now",
    ])
    // Nothing can be changed in money yet, and a rule that says otherwise is signed.
    const kept = {
      ...bare(),
      lines: [{ ...line("area:money", { act: 0 }), party: "eido" }],
    }
    expect(said(kept, bare())).toEqual([
      "+ Money for eido: may do more there once eido can",
    ])
  })

  test("a rule or a group that goes is named, though it is no longer there", () => {
    const saved = accessRules()
    const next = removeGroup(saved, "garden")
    expect(said(saved, next)).toEqual([
      "- Garden in email and documents for Claude: every word → a short summary; sensitive subjects, contact details and amounts hidden too",
    ])
    expect(goneRules(saved, next)).toEqual(["Garden"])
    expect(goneRules(saved, saved)).toEqual([])
  })

  test("a real name that starts or stops to show has a line of its own, which holds everywhere", () => {
    const listed = { ...ROWAN, showName: true as const }
    // Nothing is open at all: the name waits there all the same, so the signature covers it.
    for (const dial of [0, 3]) {
      const off = bare(dial)
      const on = saveGroup(off, listed)
      expect(said(off, on)).toEqual([
        "+ Rowan Hale for Claude: their real name always shows, everywhere",
      ])
      expect(said(on, off)).toEqual([
        "- Rowan Hale for Claude: their real name no longer always shows",
      ])
      expect(said(on, removeGroup(on, ROWAN.id))).toEqual([
        "- Rowan Hale for Claude: their real name no longer always shows",
      ])
      expect(rows(off, on)[0]?.pair).toEqual({
        party: "claude",
        thing: "group:rowan-hale",
      })
    }
  })

  test("another address for a real name that shows is told apart from what it opens", () => {
    const saved = accessRules({
      groups: [{ ...ROWAN, showName: true }],
      lines: [line("group:rowan-hale", { see: 100, hide: [] })],
    })
    const next = saveGroup(saved, {
      ...ROWAN,
      showName: true,
      match: ["rowan@example.com", "rowan@example.org"],
    })
    expect(said(saved, next)).toEqual([
      "+ Rowan Hale for Claude: their real name always shows, everywhere",
      "+ Rowan Hale in email and texts for Claude: every word of more than before",
    ])
  })

  test("the dial is said by its names, and only when it turned", () => {
    expect(dialWords(bare(3), bare(4))).toBe("Balanced → Open")
    expect(dialWords(bare(3), accessRules())).toBeUndefined()
  })
})

const ALL = [
  "numbers",
  "sensitive",
  "contact",
  "amounts",
  "people",
  "when",
] as const

test("invariant: whatever opens is in a line, for every setting of the dial", () => {
  for (const from of [0, 1, 2, 3, 4, 5])
    for (const to of [0, 1, 2, 3, 4, 5]) {
      const [saved, draft] = [accessRules({ dial: from }), bare(to)]
      const opens = changesOf(saved, draft).filter((change) => change.wider)
      const named = new Set(
        rows(saved, draft)
          .filter((row) => row.wider)
          .map(({ pair }) => `${pair.party} ${pair.thing}`)
      )
      for (const { party, thing, area, after } of opens)
        // Garden's own rule says nothing of acting, so there Email's line speaks for it.
        expect(named).toContain(
          thing === "group:garden" && after.actFrom === "dial"
            ? `${party} area:${area}`
            : `${party} ${thing}`
        )
      expect(
        rows(saved, draft).every(({ text }) => !/^\s*$|undefined/.test(text))
      ).toBe(true)
    }
})

test("who gets more off the Mac is named, and eido itself is not", () => {
  const more = rows(bare(0), bare(3))
  expect(outsideNames(bare(3), more)).toBe("Claude")
  expect(outsideNames(bare(0), rows(bare(3), bare(0)))).toBeUndefined()
  const held = {
    ...bare(),
    lines: [{ ...line("area:email", { act: 1 }), party: "eido" }],
  }
  expect(outsideNames(bare(), rows(held, bare()))).toBeUndefined()
})

test("a rule's name leaves out Claude where only Claude is off the Mac", () => {
  const rules = bare()
  const pair = { thing: "area:email", party: "claude" }
  expect(ruleName(rules, pair)).toBe("Email for Claude")
  expect(ruleName(rules, pair, undefined, false)).toBe("Email")
  expect(ruleName(rules, { ...pair, party: "eido" }, undefined, false)).toBe(
    "Email for eido"
  )
})

describe("the offers of the newest defaults", () => {
  const PARTIES = ["eido", "claude"]
  const short = (rules: GateAccessRules, chosen = false) =>
    accessOffers(rules, chosen, PARTIES).map((offer) => {
      const { name, text, closed } = offerRow(offer)
      return `${closed ? "closed, " : ""}${name}: ${text}`
    })
  /** What the first rules are for an owner who changed nothing: to-dos and the calendar are read. */
  const PRIVATE = ["numbers", "sensitive", "contact"] as const
  const first = accessRules({
    dial: 0,
    groups: [],
    lines: [
      line("area:todos", { see: 100, hide: [...PRIVATE], act: 1 }),
      line("area:calendar", { see: 80, hide: [...PRIVATE], act: 1 }),
      line("area:email", { see: 0, hide: [...ALL], act: 1 }),
    ],
  })

  test("each is one short line with only what is different from now", () => {
    expect(short(first)).toEqual([
      "closed, Email: a short summary; can ask eido questions and see who is owed a reply",
      "closed, Texts: who, when and the gist",
      "closed, Money: who, when and the subject",
      "closed, Documents: a short summary",
      "Calendar: contact details no longer hidden",
      "To-dos: contact details no longer hidden; changes them without asking",
    ])
  })

  test("what gets something today is not called closed, and says from what", () => {
    const some = accessRules({
      dial: 0,
      groups: [],
      lines: [line("area:docs", { see: 5, hide: [...ALL], act: 0 })],
    })
    expect(short(some)[3]).toMatch(
      /^Documents: only a count → a short summary; .* no longer hidden$/
    )
  })

  test("what is hidden in all of them is said once", () => {
    const offers = accessOffers(first, false, PARTIES)
    expect(hiddenInAll(offers)).toEqual(["numbers", "sensitive"])
    expect(hiddenInAll(offers.filter(({ area }) => area === "email"))).toEqual([
      "numbers",
      "sensitive",
      "contact",
      "amounts",
    ])
    expect(hiddenInAll([])).toEqual([])
  })

  test("eido's own is told apart, and answers come only with a summary", () => {
    const offer = (party: string, see: number) =>
      offerRow({
        id: "x",
        party,
        area: "email",
        before: LEVEL(0),
        after: LEVEL(see),
      })
    expect(offer("eido", 0)).toEqual({
      name: "Email for eido",
      text: "",
      closed: false,
    })
    expect(offer("claude", 25).text).toBe(
      "who, when and the subject; can see who is owed a reply"
    )
    expect(offer("claude", 5).text).toBe("only a count")
  })
})

const LEVEL = (see: number) => ({
  see,
  hide: [],
  act: 0 as const,
  readFrom: "dial",
  actFrom: "dial",
})

describe("what a wrong guess does", () => {
  const guess = (lines: GateAccessLine[], thing: string, party = "claude") =>
    guessWords(
      accessRules({ groups: [ROWAN, GARDEN, WRITTEN, NEW], lines }),
      { thing, party },
      "email"
    )
  test("a topic that opens could show something else", () => {
    expect(
      guess(
        [line("group:email/garden", { see: 100, hide: [] })],
        "group:email/garden"
      )
    ).toBe("A wrong guess would show Claude every word of something else.")
    // The same words but less hidden is an opening as well.
    expect(
      guess(
        [line("group:email/garden", { see: 45, hide: ["numbers"] })],
        "group:email/garden"
      )
    ).toBe("A wrong guess would show Claude a short summary of something else.")
  })

  test("a topic that closes could miss one", () => {
    const missed = "eido can miss some. Those follow the rule for the area."
    expect(
      guess([line("group:garden", { see: 0, hide: [...ALL] })], "group:garden")
    ).toBe(missed)
    expect(guess([line("group:garden", { act: 0 })], "group:garden")).toBe(
      missed
    )
  })

  test("there is nothing to say of a fact, or of a topic with no rule or no effect", () => {
    expect(
      guess(
        [line("group:rowan-hale", { see: 0, hide: [] })],
        "group:rowan-hale"
      )
    ).toBeUndefined()
    expect(guess([], "group:garden")).toBeUndefined()
    expect(
      guess([line("group:garden", { act: 1 })], "group:garden")
    ).toBeUndefined()
  })
})

describe("what was switched off before the rules", () => {
  test("every tool there was to switch off has words of its own", () => {
    // The gate only reads that old setting, so this list is all there will ever be.
    const words = [
      "approvals_waiting",
      "proposal_status",
      "connector_health",
      "reply_tracking",
      "ask_local",
      "things_list",
      "things_due",
      "things_todo",
      "things_projects",
      "things_areas_tags",
      "reminders_list",
      "calendar_busy",
      "calendar_events",
      "calendar_list",
      "propose_email",
      "propose_things_todo",
      "propose_things_schedule",
      "propose_things_complete",
      "propose_things_update",
      "propose_things_cancel",
      "propose_things_project",
      "propose_reminder",
      "propose_reminder_complete",
      "propose_calendar_event",
      "propose_calendar_event_update",
    ].map(toolWords)
    expect(new Set(words).size).toBe(words.length)
    // "Switches on what you had off: seeing events, writing email."
    expect(words.filter((one) => !/^[a-z]+ing /.test(one))).toEqual([])
    // One this version does not know is named as the gate names it, never left out.
    expect(toolWords("events_v2")).toBe("events v2")
  })
})

describe("what a rule is about, in a sentence", () => {
  test.each([
    ["area:calendar", "from the calendar"],
    ["group:garden", "about Garden"],
    ["group:docs/garden", "about Garden in documents"],
    ["group:rowan-hale", "from Rowan Hale"],
    ["group:garden+written", "about Garden from anyone I’ve written to"],
    ["item:docs:one", "from this one item"],
  ])("%s", (thing, words) => {
    expect(
      aboutWords(
        accessRules({ groups: [...accessRules().groups, WRITTEN] }),
        thing
      )
    ).toBe(words)
  })
})

describe("the way back to what was closed since the last signature", () => {
  const signed = accessRules()
  const rules = {
    ...stopArea(signed, { party: "claude", area: "email" }),
    linesOnly: true as const,
  }
  const area = { party: "claude", thing: "area:email" }
  test("is offered on a rule that gave more, and keeps ended what ended for good", () => {
    expect(beforeClosing({ rules, signed }, area, "email")).toEqual({
      ...signed,
      linesOnly: true,
    })
  })
  test("is not offered on another rule, or when nothing was closed", () => {
    const docs = { party: "claude", thing: "area:docs" }
    expect(beforeClosing({ rules, signed }, docs, "docs")).toBeUndefined()
    expect(beforeClosing({ rules }, area, "email")).toBeUndefined()
    const added = { party: "claude", thing: "group:later" }
    expect(beforeClosing({ rules, signed }, added, "email")).toBeUndefined()
  })
})

describe("what the gate adds to the view", () => {
  test("changes that wait are counted for one party in one area", () => {
    const view = {
      ...accessView(),
      waiting: [
        { party: "claude", area: "email" as const, count: 2 },
        { party: "eido", area: "email" as const, count: 5 },
        { party: "claude", area: "todos" as const, count: 1 },
      ],
    }
    expect(waitingIn(view, "claude", "email")).toBe(2)
    expect(waitingIn(view, "claude", "docs")).toBe(0)
    expect(waitingIn(accessView(), "claude", "email")).toBeUndefined()
  })

  test("what stopped is said, and nothing when the gate does not say", () => {
    expect(stoppedWords(accessView())).toBeUndefined()
    expect(stoppedWords({ ...accessView(), stopped: ["replies"] })).toBe(
      "Claude can’t see who is owed a reply until you let it."
    )
    expect(
      stoppedWords({ ...accessView(), stopped: ["replies", "questions"] })
    ).toBe(
      "Claude can’t ask eido questions or see who is owed a reply until you let it."
    )
  })
})

test("every area has a name in a line", () => {
  const next = {
    ...bare(0),
    lines: ACCESS_AREAS.map((area) =>
      line(`area:${area}`, { see: 100, hide: [] })
    ),
  }
  expect(rows(bare(0), next).map(({ name }) => name)).toEqual([
    "Email for Claude",
    "Texts for Claude",
    "Money for Claude",
    "Documents for Claude",
    "Calendar for Claude",
    "To-dos for Claude",
  ])
})
