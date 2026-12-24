import { describe, expect, it } from "vitest"
import type { GateCleanDetail } from "../generated/types"
import { cleanDetails } from "./details"
import {
  cleanItems,
  cleanText,
  lettersApart,
  newLetters,
  restoreText,
} from "./stand-ins"

const TEXT =
  "Dana Whitlock wants $1,850 by Friday.\nMy surgery is on Monday. The password is Maple7Lantern ok"
const details = cleanDetails(TEXT, { terms: { health: ["surgery"] } })
const at = (dial: number) => (detail: GateCleanDetail) => dial >= detail.at

const WXV = {
  letters: "WXV",
  items: [
    { n: 1, type: "Person", value: "Dana Whitlock" },
    { n: 2, type: "Amount", value: "$1,850" },
  ],
} as const
const KBN = {
  letters: "KBN",
  items: [{ n: 1, type: "Person", value: "Robin Vale" }],
} as const
const restore = (
  answer: string,
  options: Parameters<typeof restoreText>[3] = {},
  gone: string[] = ["ZZZ"]
) => restoreText(answer, [WXV, KBN], gone, options)
const text = (answer: string, options?: Parameters<typeof restoreText>[3]) =>
  restore(answer, options)
    .pieces.map((piece) => (piece.kind === "back" ? piece.text : piece.raw))
    .join("")

describe("newLetters", () => {
  it("never picks letters one slip away from a text's, or already in the text", () => {
    const taken: string[] = []
    for (let i = 0; i < 124; i++) {
      const letters = newLetters(
        taken,
        "about bcd1",
        (below) => (i * 7919) % below
      )
      if (letters === undefined) throw new Error("ran out of letters")
      expect(letters).not.toBe("BCD")
      expect(taken.every((other) => lettersApart(other, letters) >= 2)).toBe(
        true
      )
      taken.push(letters)
    }
  })

  it("says so when none are left", () => {
    const all = [..."BCDFGHJKMNPQRSTVWXZ"].flatMap((a, i, list) =>
      list.map((b, j) => a + b + (list[(i + j) % list.length] ?? ""))
    )
    expect(newLetters(all, "", () => 0)).toBeUndefined()
  })
})

describe("cleanText", () => {
  it.each([
    [
      0,
      "Dana Whitlock wants $1,850 by Friday.\nMy surgery is on Monday. The password is [password removed] ok",
    ],
    [
      400,
      "Dana Whitlock wants [Amount WXV2] by Friday.\n[Private sentence WXV4]. The password is [password removed] ok",
    ],
    [
      600,
      "[Person WXV1] wants [Amount WXV2] by [Date WXV3].\n[Private sentence WXV4]. The password is [password removed] ok",
    ],
  ])("at %i", (dial, expected) => {
    expect(cleanText(TEXT, details, "WXV", at(dial))).toBe(expected)
  })

  it("keeps a way back only for what is in the clean text, and never for a password", () => {
    expect(cleanItems(details, at(600))).toEqual([
      { n: 1, type: "Person", value: "Dana Whitlock" },
      { n: 2, type: "Amount", value: "$1,850" },
      { n: 3, type: "Date", value: "Friday" },
      { n: 4, type: "Private sentence", value: "My surgery is on Monday" },
    ])
  })
})

describe("restoreText", () => {
  it.each([
    [
      "Hi [Person WXV1], [Amount WXV2] is fine",
      "Hi Dana Whitlock, $1,850 is fine",
    ],
    ["hi person wxv1!", "hi Dana Whitlock!"],
    ["Ask WXV1 or (Person WXV-1)", "Ask Dana Whitlock or (Dana Whitlock)"],
    ["[ Person  WXV 1 ]", "Dana Whitlock"],
    ["[Person WXV1] and [Person KBN1]", "Dana Whitlock and Robin Vale"],
  ])("%s", (answer, expected) => {
    expect(text(answer)).toBe(expected)
  })

  it.each([
    ["another number", "[Person WXV9]", "unknown"],
    ["letters nobody has", "[Person HHH1]", "unknown"],
    ["a deleted text", "[Person ZZZ1]", "gone"],
    ["a link", "https://pay.example/?to=[Person WXV1]", "link"],
    ["a link without https", "pay.example/[Person WXV1]", "link"],
    ["a link of another kind", "app://open?to=[Person WXV1]", "link"],
  ])("leaves %s as it came", (_, answer, why) => {
    expect(restore(answer).pieces).toEqual([
      { kind: "left", raw: answer, text: answer, why },
    ])
  })

  it.each([
    ["the wrong kind", "[Amount WXV1]", "Dana Whitlock"],
    ["a garbled kind", "[Persn WXV1]", "Dana Whitlock"],
    ["one wrong letter", "[Person WXT1]", "Dana Whitlock"],
  ])("asks about %s and puts nothing back", (_, answer, value) => {
    expect(restore(answer).pieces).toEqual([
      { kind: "ask", raw: answer, text: value, standIn: "[Person WXV1]" },
    ])
  })

  it("leaves ordinary brackets, links and codes alone", () => {
    const answer =
      "See [1] and [the notes](https://a.example/x), code HHH1, WXV11x."
    expect(restore(answer).pieces).toEqual([
      { kind: "text", raw: answer, text: answer },
    ])
  })

  it("only guesses at a stand-in without letters when one text is named", () => {
    const one = restore("[Person WXV1] owes [Amount 2]")
    expect(one.pieces.at(-1)).toMatchObject({ kind: "ask", text: "$1,850" })
    const two = restore("[Person WXV1], [Person KBN1] owe [Amount 2]")
    expect(two.pieces.at(-1)).toMatchObject({ kind: "left", why: "unknown" })
  })

  it("asks the owner to pick when no stand-in kept its letters, then uses the pick", () => {
    const answer = "Hi [Person 1]"
    expect(restore(answer)).toMatchObject({ pick: true, found: [] })
    const picked = restore(answer, { picked: "KBN" })
    expect(picked.pick).toBe(false)
    expect(picked.pieces.at(-1)).toMatchObject({
      kind: "back",
      text: "Robin Vale",
    })
  })

  it("names each text it found, what came back and what the answer left out", () => {
    expect(
      restore("[Person WXV1], [person wxv1], [Person ZZZ4]")
    ).toMatchObject({
      found: [{ letters: "WXV", back: 2 }],
      gone: ["ZZZ"],
      unused: ["$1,850"],
    })
  })

  it("points out a figure that was not in the text on the screen", () => {
    const open = { letters: "WXV", shared: "[Person WXV1] paid $5" }
    const figures = restore("[Person WXV1]: $5 and $1,710", { open })
      .pieces.filter((piece) => piece.why === "figure")
      .map((piece) => piece.raw)
    expect(figures).toEqual(["$1,710"])
  })
})
