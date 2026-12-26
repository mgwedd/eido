import { describe, expect, it } from "vitest"
import type { GateAssistantApart } from "../generated/types"
import type { Between } from "./written"
import { hasWords, isApart, readTitle, wordsWritten } from "./written"
import * as written from "./written"

const isSubject = (between: Between, subject: string) =>
  written.isSubject(between, readTitle(subject))
const isWritten = (between: Between, title: string) =>
  written.isWritten(between, readTitle(title))

const FENCE = ["Fence panel ", ""]

describe("a subject a reader wrote by stand-in", () => {
  it.each([
    ["as it was sent", "Fence panel Dana Whitlock"],
    ["in a reply", "Re: Fence panel Dana Whitlock"],
    ["passed on and answered", "RE: Fwd: Fence panel Dana"],
    ["in a reply in another language", "SV: Fence panel Dana"],
    ["counted", "Re[2]: Fence panel Dana"],
    ["from outside a company", "[EXTERNAL] Fence panel Dana Whitlock"],
    [
      "in what a mail program answers by itself",
      "Automatic reply: Fence panel Dana",
    ],
    ["in another case and spacing", " fence  panel\tDANA"],
    ["with characters that do not show", "Fe\u200Bnce panel Dana"],
  ])("is found %s", (_, subject) => {
    expect(isSubject(FENCE, subject)).toBe(true)
  })

  it("invariant: is found whoever the mail names in its place", () => {
    for (const name of ["Dana Whitlock", "Dora", "dana@yard.example", "x: y"])
      expect(isSubject(FENCE, `Re: Fence panel ${name}`), name).toBe(true)
  })

  it.each([
    ["another one", "Fence trim Dana"],
    ["one that only holds it", "About the Fence panel Dana"],
    ["only its start", "Fence"],
    ["one with nobody", "Re: Fence panel "],
    ["nothing", ""],
  ])("is not %s", (_, subject) => {
    expect(isSubject(FENCE, subject)).toBe(false)
  })

  it("is found with people on every side of its words, in their order", () => {
    const between = ["", " and ", " at ten"]
    expect(isSubject(between, "Dana and Avery at ten")).toBe(true)
    expect(isSubject(between, "Re: Dana and Avery at ten")).toBe(true)
    expect(isSubject(between, "Dana at ten and Avery")).toBe(false)
    // No two pieces share a letter.
    expect(isSubject(["at ", " at ", " at ten"], "at x at ten")).toBe(false)
  })

  it("is found where a password or a code was taken out of it", () => {
    expect(isSubject(FENCE, "Re: Fence [hidden] Dana")).toBe(true)
    expect(isSubject(FENCE, "Fence panel [hidden]")).toBe(true)
    expect(isSubject(["Pin 4471 ", ""], "Pin [hidden] Dana")).toBe(true)
    expect(isSubject(["Pin 4471"], "Re: Pin [hidden]")).toBe(true)
    expect(isSubject(["", " pin 4471"], "Dana pin [hidden]")).toBe(true)
    expect(isSubject(FENCE, "Your code is [hidden]")).toBe(false)
    expect(isSubject(["", " fence"], "Dana [hidden] car")).toBe(false)
    expect(isSubject(["Pin 4471"], "Car [hidden]")).toBe(false)
  })

  it("is the same with the prefix a reply drops", () => {
    expect(isSubject(["Re: Fence ", ""], "Fence Dana")).toBe(true)
    expect(isSubject(["Re: Fence ", ""], "AW: Fence Dana")).toBe(true)
  })

  it("is read in no time whatever it is made of", () => {
    const start = performance.now()
    expect(
      isSubject(
        Array.from({ length: 60 }, () => "a "),
        `${"a: ".repeat(300)}b`
      )
    ).toBe(false)
    expect(performance.now() - start).toBeLessThan(500)
  })
})

describe("what a mail program put before a subject", () => {
  it.each([
    ["Re: Fence", "Re: "],
    [" RE:Fwd :  Fence", "RE:Fwd : "],
    ["Fence", ""],
    // Anything else before it is somebody's text.
    ["Dana, Dora: Fence", ""],
    ["Re: Dana, Dora: Fence", "Re: "],
    ["[EXTERNAL] Re: Fence", ""],
  ])("%j has %j", (subject, prefix) => {
    expect(readTitle(subject).prefix).toBe(prefix)
  })
})

describe("hasWords", () => {
  it("is false where any text would be that one", () => {
    for (const between of [
      ["", ""],
      ["Re: ", " - ", "!"],
      ["Fwd: re: ", ""],
      ["", "'s"],
      ["to ", " at 7"],
      ["\u8239 ", ""],
    ])
      expect(hasWords(between), between.join("*")).toBe(false)
    for (const between of [
      ["", " car"],
      ["Re: fence ", ""],
      ["\u5348\u9910 ", ""],
      ["\u0926\u093F\u0928 ", ""],
    ])
      expect(hasWords(between), between.join("*")).toBe(true)
  })
})

describe("isWritten", () => {
  it("takes a title whole, with whatever stands in the gaps", () => {
    expect(isWritten(["Call ", ""], "Call Dana Whitlock")).toBe(true)
    expect(isWritten(["Call ", ""], "call the plumber ")).toBe(true)
    expect(isWritten(["Re: call ", ""], "Re: call Dana")).toBe(true)
    expect(isWritten(["Call ", ""], "Re: call Dana")).toBe(false)
    expect(isWritten(["Call ", " back"], "Call Dana")).toBe(false)
    expect(isWritten(["Buy stamps"], "Buy stamps")).toBe(true)
    expect(isWritten(["Buy stamps"], "Buy stamps today")).toBe(false)
  })
})

describe("isApart", () => {
  const apart: GateAssistantApart = {
    items: [{ area: "todos", id: "t1" }],
    titled: [
      { area: "email", between: FENCE, since: "2030-05-10T09:00:00.000Z" },
      {
        area: "calendar",
        between: ["Lunch with ", ""],
        since: "2030-05-10T09:00:00.000Z",
      },
    ],
  }

  it("goes by the id, or by the title in the same area", () => {
    const is = (
      area: "todos" | "calendar" | "email",
      id: string,
      titled = ""
    ) => isApart(apart, { area, id, titled })
    expect(is("todos", "t1")).toBe(true)
    expect(is("calendar", "t1")).toBe(false)
    expect(is("todos", "t2", "Lunch with Dana")).toBe(false)
    expect(is("calendar", "e1", "Lunch with Dana")).toBe(true)
    expect(is("calendar", "e1", "Re: Lunch with Dana")).toBe(false)
    expect(is("email", "m1", "Re: Fence panel Dana")).toBe(true)
    expect(is("email", "m1", "Lunch with Dana")).toBe(false)
    expect(isApart(apart, { area: "email", id: "m1" })).toBe(false)
    expect(isApart(undefined, { area: "todos", id: "t1" })).toBe(false)
  })

  it("knows an event by its id on every day it is on once it repeats, and a to-do by all of its id", () => {
    const at = (area: "todos" | "calendar", id: string) =>
      isApart({ items: [{ area, id: "AB12" }], titled: [] }, { area, id })
    expect(at("calendar", "recurrence:AB12:2030-05-12T09:00:00Z")).toBe(true)
    expect(at("calendar", "recurrence:AB1:2030-05-12T09:00:00Z")).toBe(false)
    expect(at("todos", "recurrence:AB12:2030-05-12T09:00:00Z")).toBe(false)
  })

  it("leaves in what is clearly older than what the reader wrote", () => {
    const lunch = (changed?: string) =>
      isApart(apart, {
        area: "calendar",
        id: "e1",
        titled: "Lunch with Dana",
        changed,
      })
    expect(lunch("2030-05-08T08:59:00Z")).toBe(false)
    expect(lunch("2030-05-08T09:01:00Z")).toBe(true)
    expect(lunch("2030-06-01T09:00:00Z")).toBe(true)
    // When it was changed is not known, so it may be the one.
    expect(lunch()).toBe(true)
    // One that is known by its id is meant whenever it was changed.
    expect(
      isApart(apart, { area: "todos", id: "t1", changed: "2029-01-01" })
    ).toBe(true)
  })
})

describe("wordsWritten", () => {
  const since = "2030-05-10T09:00:00.000Z"
  const apart = (...titled: GateAssistantApart["titled"]) => ({
    items: [],
    titled,
  })
  const mail = {
    area: "email" as const,
    id: "m1",
    titled: "Re: Fence panel Dana Whitlock",
  }
  const fence = { area: "email" as const, between: FENCE, since }

  it("invariant: counts what the reader wrote around a name, and never the name", () => {
    const words = (...looked: string[]) =>
      wordsWritten(apart(fence), mail, looked)
    expect(words("fence", "panel", "fee")).toBe(2)
    expect(words("dana")).toBe(0)
    expect(words("whitlock", "dora")).toBe(0)
  })

  it("is only for a mail that a reader wrote by stand-in", () => {
    const other = { ...mail, titled: "Fence trim Dana" }
    expect(wordsWritten(apart(fence), other, ["fence"])).toBeUndefined()
    expect(wordsWritten(undefined, mail, ["fence"])).toBeUndefined()
  })

  it("counts only what all of the subjects that fit hold", () => {
    const wider = { ...fence, between: ["Fence ", ""] }
    expect(wordsWritten(apart(fence, wider), mail, ["fence", "panel"])).toBe(1)
  })

  it("counts nothing of a subject the owner changed, or in a file that came with it", () => {
    const changed = { ...fence, changed: true as const }
    expect(wordsWritten(apart(changed), mail, ["fence"])).toBe(0)
    expect(wordsWritten(apart(fence), { ...mail, within: {} }, ["fence"])).toBe(
      0
    )
  })
})
