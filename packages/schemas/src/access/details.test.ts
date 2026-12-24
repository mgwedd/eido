import { describe, expect, it } from "vitest"
import { CLEAN_DIAL_MAX, cleanDetails } from "./details"
import type { CleanDetailOptions } from "./details"

const terms = { health: ["surgery"], legal: ["lawsuit"] }
const find = (text: string, options: Omit<CleanDetailOptions, "terms"> = {}) =>
  cleanDetails(text, { terms, ...options })
const list = (text: string, options?: Omit<CleanDetailOptions, "terms">) =>
  find(text, options).map(({ type, value }) => `${type}: ${value}`)

describe("cleanDetails", () => {
  it.each([
    ["paid to account 4471 2290.", ["Account: 4471 2290"]],
    ["Invoice #A-2044 is late", ["Number: A-2044"]],
    [
      "Send GB82 WEST 1234 5698 7654 32",
      ["Account: GB82 WEST 1234 5698 7654 32"],
    ],
    ["It is 4000 0012 3456 7899 ok", ["Account: 4000 0012 3456 7899"]],
    ["Write to dana@yard.example", ["Email: dana@yard.example"]],
    ["It is at https://yard.example/slip", ["Link: https://yard.example/slip"]],
    ["It is on yard.example now", ["Link: yard.example"]],
    ["Meet at 18 Pier Road", ["Address: 18 Pier Road"]],
    ["Call 555-0142", ["Phone: 555-0142"]],
    ["It needs $1,850 now", ["Amount: $1,850"]],
    ["Come by on March 3, 2027", ["Date: March 3, 2027"]],
    ["We live in Lisbon", ["Place: Lisbon"]],
    ["He works for Harbor Yachts", ["Company: Harbor Yachts"]],
    ["Should Dana Whitlock pay?", ["Person: Dana Whitlock"]],
    ["I saw Dana's boat", ["Person: Dana"]],
    ["My sister agreed", []],
    ["Thanks! Should I pay?", []],
  ])("%s", (text, expected) => {
    expect(list(text)).toEqual(expected)
  })

  it("gives one person one number, by full or first name", () => {
    const [dana] = find("Dana Whitlock called. I asked Dana to wait.")
    expect(dana).toMatchObject({ n: 1, value: "Dana Whitlock" })
    expect(dana?.spans).toEqual([
      { from: 0, to: 13 },
      { from: 30, to: 34 },
    ])
  })

  it("hides a name everywhere once it is found, also at the start of a sentence", () => {
    const text =
      "I met Dana Whitlock. Dana left. Did Whitlock call Dr. Ortiz? Dr. May"
    const [dana, ortiz] = find(text)
    expect(dana?.spans.map(({ from, to }) => text.slice(from, to))).toEqual([
      "Dana Whitlock",
      "Dana",
      "Whitlock",
    ])
    expect(ortiz?.spans).toHaveLength(1)
  })

  it("keeps a first name apart when two people have it", () => {
    expect(list("I met Dana Whitlock and Dana Reed. I like Dana.")).toEqual([
      "Person: Dana Whitlock",
      "Person: Dana Reed",
      "Person: Dana",
    ])
  })

  it("does not join two names across a line break", () => {
    expect(list("Yours,\nDana\nShould we go?")).toEqual(["Person: Dana"])
  })

  it("never returns a password, only where it stands", () => {
    const text = "The password is Maple7Lantern ok"
    expect(find(text)).toEqual([
      {
        n: 0,
        kind: "secret",
        type: "Detail",
        value: "",
        spans: [{ from: 16, to: 29 }],
        at: 0,
      },
    ])
  })

  it("cuts a password out of a sensitive sentence it is part of", () => {
    const [sentence] = find(
      "My surgery portal password is Maple7Lantern today."
    )
    expect(sentence?.type).toBe("Private sentence")
    expect(sentence?.value).toBe(
      "My surgery portal password is (password removed) today"
    )
  })

  it("keeps an amount whole in a text that also holds a password", () => {
    expect(list("The password is Maple7Lantern.\nI owe $4,200?")).toEqual([
      "Detail: ",
      "Amount: $4,200",
    ])
  })

  it("keeps what is left of a detail when a surer one takes part of it", () => {
    expect(list("I like Harbor Dana Yachts", { words: ["Dana"] })).toEqual([
      "Company: Harbor",
      "Detail: Dana",
      "Company: Yachts",
    ])
  })

  it("takes names from the Mac's index and model, in any case", () => {
    expect(
      list("ask robin about northwind in porto", {
        names: [
          { type: "Person", value: "Robin" },
          { type: "Company", value: "Northwind" },
          { type: "Place", value: "Porto" },
          { type: "Person", value: "Nobody" },
        ],
      })
    ).toEqual(["Person: robin", "Company: northwind", "Place: porto"])
  })

  it("points into the text as it was written, look-alikes and hidden characters included", () => {
    const text = "\u200Bﬁne: pay ＄20 to D\u200Bana Whitlock"
    const shown = find(text).map(({ spans: [span] }) =>
      text.slice(span?.from, span?.to)
    )
    expect(shown).toEqual(["＄20", "D\u200Bana Whitlock"])
  })

  it("keeps the numbers a text already has when a new detail comes first", () => {
    const first = find("Pay $20 to Dana Whitlock")
    const again = find("Pay $20 to Dana Whitlock", {
      words: ["pay"],
      numbered: first,
    })
    expect(again.map(({ n, value }) => [n, value])).toEqual([
      [3, "Pay"],
      [1, "$20"],
      [2, "Dana Whitlock"],
    ])
  })

  it("puts the kinds on the dial in order and each detail in its own place", () => {
    const text =
      "Dana Whitlock had surgery. Call 555-0142 or 555-0143 about account 4471 2290, $20, Friday."
    expect(find(text).map(({ kind, at }) => [kind, at])).toEqual([
      ["sensitive", 200],
      ["people", 500],
      ["contact", 250],
      ["contact", 300],
      ["numbers", 100],
      ["amounts", 400],
      ["when", CLEAN_DIAL_MAX],
    ])
  })

  it("answers a long hostile text quickly", () => {
    const text = `${"A1-".repeat(3_000)} ${"Dana ".repeat(4_000)} ${"password ".repeat(1_000)}`
    const started = performance.now()
    find(text)
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})
