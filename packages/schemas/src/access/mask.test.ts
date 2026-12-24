import { describe, expect, it } from "vitest"
import { ACCESS_HIDES } from "./model"
import {
  findPrivate,
  foldText,
  holdsPassword,
  maskText,
  maskedText,
  sensitiveText,
  sentences,
} from "./mask"
import { readsAsAddress } from "./exact"
import type { MaskOptions } from "./mask"

const terms = { health: ["surgery", "prescription"], legal: ["lawsuit"] }
const mask = (
  text: string,
  hide: MaskOptions["hide"] = [],
  names: string[] = []
) => maskedText(maskText(text, { hide, names, terms }))

describe("invariant: passwords and codes are hidden whatever the owner set", () => {
  it.each([
    ["Your code is 482913. Bye", "482913"],
    ["Your verification number is 448 201. Lunch?", "448 201"],
    ["482913 is your sign-in code", "482913"],
    ["Here is the one-time password:\n77-31-09", "77-31-09"],
    ["The wifi password is hunterhunter ok", "hunterhunter"],
    ["Password for the router: Blue!Horse", "Blue!Horse"],
    ["pin = 4471", "4471"],
    ["Your password for the results page is Maple7Lantern.", "Maple7Lantern"],
    ["Use token ghp_abcdefghijklmnop1234", "ghp_abcdefghijklmnop1234"],
    ["ssn 078-05-1120 on file", "078-05-1120"],
    [
      "Reset it here: https://site.example/r/Zk39dkS02lsPqz81mm now",
      "Zk39dkS02lsPqz81mm",
    ],
    // Put together here, so the check for committed keys does not take it for one.
    [`-----BEGIN ${"PRIVATE"} KEY-----\nabc\n-----END PRIVATE KEY-----`, "abc"],
    ["Y\u200Bour co\u200Bde is 4\u200B82913", "82913"],
    ["Your code is ４８２９１３", "482913"],
    ["Password: correct horse battery", "horse battery"],
    ["the password is \u201Copen sesame\u201D, ok", "sesame"],
    ["pw = hunterhunter", "hunterhunter"],
    ["Code: XKQPWZ", "XKQPWZ"],
    [`Recovery phrase: ${"apple river ".repeat(12)}stone`, "stone"],
    ["Finish signing in with\n\n4829", "4829"],
  ])("%s", (text, secret) => {
    const shown = mask(text)
    expect(shown).not.toContain(secret)
    expect(shown).toContain("[hidden]")
  })

  it.each([
    ["Your sign-in code", "Hi,\n\nUse this:\n\nsoon.\n\n4829\n", "4829"],
    ["Wifi password", "correcthorse", "correcthorse"],
    ["Lockbox", "4417#", "4417"],
    [
      "Recovery phrase",
      "Written down:\ncorrect horse battery",
      "horse battery",
    ],
  ])("under the title %s", (under, text, secret) => {
    expect(mask(text)).toContain(secret)
    expect(
      maskedText(maskText(text, { hide: [], terms, under }))
    ).not.toContain(secret)
  })

  it("leaves a sentence under such a title", () => {
    const text = "Ask Dana, who set it up. It is on the router."
    expect(
      maskedText(maskText(text, { hide: [], terms, under: "Wifi password" }))
    ).toBe(text)
  })

  it("leaves an ordinary text alone", () => {
    const text =
      "Dinner on Sunday at 7? The boat needs 3 coats of paint, about $60."
    expect(mask(text)).toBe(text)
  })
})

describe("maskText hides what the owner chose, and only that", () => {
  it.each([
    ["numbers", "paid to account 4471 2290.", "paid to [hidden]."],
    ["numbers", "tracking 1Z999AA10123456784 is out", "[hidden] is out"],
    [
      "contact",
      "Write to dana@yard.example or call 555-0142",
      "Write to [hidden] or call [hidden]",
    ],
    [
      "contact",
      "Call (518) 555-0142 or +44 20 7946 0958",
      "Call [hidden] or [hidden]",
    ],
    ["contact", "Meet at 18 Pier Road, apt 4", "Meet at [hidden]"],
    ["contact", "dana [at] yard [dot] example works", "[hidden] works"],
    ["amounts", "It needs a $1,850 deposit", "It needs a [hidden] deposit"],
    ["amounts", "about 1,850 dollars or 12%", "about [hidden] or [hidden]"],
    [
      "when",
      "Tuesday at 10 AM, then March 3, 2027",
      "[hidden] at [hidden], then [hidden]",
    ],
    ["when", "See you tomorrow in Lisbon", "See you [hidden] in [hidden]"],
    ["people", "Hi Sam, Dana Whitlock will come", "[hidden] will come"],
    [
      "people",
      "Dr. Lena Ortiz called my sister",
      "[hidden] called my [hidden]",
    ],
  ] as const)("%s: %s", (kind, text, shown) => {
    expect(mask(text, [kind])).toBe(shown)
  })

  it("hides a name eido knows in any case and with an 's", () => {
    expect(
      mask("ask robin about Robin's keys", ["people"], ["Robin Vale"])
    ).toBe("ask [hidden] about [hidden] keys")
  })

  it.each([
    ["J. Marsh", "J. Marsh: at six"],
    ["Kit \u{1F43B}", "Kit \u{1F43B}: at six"],
    ["\u{1F43B}", "\u{1F43B}: at six"],
  ])("leaves no initial or emoji of %s readable", (name, text) => {
    expect(mask(text, ["people"], [name])).toBe("[hidden]: at six")
  })

  it("drops the whole sentence of a sensitive subject, not only the word", () => {
    expect(
      mask("Mom had knee surgery on Monday. Bring the cooler.", ["sensitive"])
    ).toBe("[hidden] Bring the cooler.")
  })

  it("does not end a sentence at a title, so the rest of it is hidden too", () => {
    expect(
      mask("Dr. Ortiz sent the prescription. Thanks!", ["sensitive"])
    ).toBe("[hidden] Thanks!")
  })

  it("does not find a term inside another word", () => {
    const text = "The lawsuits page is a tab."
    expect(mask(text, ["sensitive"])).toBe(text)
  })

  it("keeps every character that is not hidden, in order", () => {
    const text = "Pay $20 to Dana by Friday."
    const shown = maskText(text, { hide: ACCESS_HIDES, names: ["Dana"], terms })
    expect(
      shown.flatMap((segment) => ("text" in segment ? [segment.text] : []))
    ).toEqual(["Pay ", " to ", " by ", "."])
  })

  it("answers a long hostile text quickly", () => {
    const text = `${"A1-".repeat(4_000)} ${"at ".repeat(4_000)} ${"password ".repeat(1_000)}`
    const started = performance.now()
    mask(text, ACCESS_HIDES)
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})

describe("findPrivate", () => {
  it("gives each hidden stretch with its value, for a use that turns it back", () => {
    const { text, stretches } = findPrivate("Pay $20 to Dana by Friday.", {
      hide: ["amounts", "people"],
      names: ["Dana"],
      terms,
    })
    expect(stretches).toEqual([
      { at: 4, kind: "amounts", value: "$20" },
      { at: 11, kind: "people", value: "Dana", label: "name" },
    ])
    for (const { at, value } of stretches)
      expect(text.slice(at, at + value.length)).toBe(value)
  })
})

describe("a stretch with a label", () => {
  const options = {
    hide: ACCESS_HIDES,
    names: ["Dana Reyes"],
    terms: {},
    patterns: { plate: "[a-z]{2}-\\d{3}", broken: "(" },
  }
  const labelled = (text: string, more: Partial<MaskOptions> = {}) =>
    findPrivate(text, { ...options, ...more }).stretches.flatMap(
      ({ label, value }) => (label === undefined ? [] : [[label, value]])
    )

  it.each([
    ["link", "https://yard.example/p"],
    ["email", "dana@yard.example"],
    ["email", "dana [at] yard [dot] example"],
    ["phone", "+44 20 7946 0958"],
    ["address", "18 Pier Road, apt 4"],
    ["address", "PO Box 12"],
    ["number", "5555 5555 5555 4444"],
    ["code", "QX7R2P9"],
    ["name", "DANA REYES"],
    ["other", "ab-123"],
  ])("is one whole %s", (label, value) => {
    expect(labelled(`See ${value} then`)).toEqual([[label, value]])
  })

  it("is found only among what is hidden", () => {
    expect(labelled("Ring +44 20 7946 0958", { hide: ["people"] })).toEqual([])
  })

  it("leaves a guess without one", () => {
    expect(labelled("Lunch with Avery Quinn on Tuesday")).toEqual([])
  })

  it("leaves the digits of an amount alone where amounts are shown", () => {
    const text = "It costs $12500 as order 48213377"
    expect(mask(text, ["numbers"])).toBe("It costs $12500 as [hidden]")
    expect(mask(text, ["numbers", "amounts"])).toBe(
      "It costs [hidden] as [hidden]"
    )
  })

  it("is never cut where another kind covers a part of it", () => {
    expect(
      labelled("At 12 St. James Road", { terms: { faith: ["james"] } })
    ).toEqual([["address", "12 St. James Road"]])
  })

  it("says where it stood when folding changed the text", () => {
    const text = "\u1112\u1161 e\u0301 \uff14\uff18\uff12\u200b\uff11\uff13 x"
    const [found] = findPrivate(text, options).stretches
    expect(found?.value).toBe("48213")
    expect(found?.given).toEqual({
      at: text.indexOf("\uff14"),
      value: "\uff14\uff18\uff12\u200b\uff11\uff13",
    })
    expect(
      findPrivate("order 48213", options).stretches[0]?.given
    ).toBeUndefined()
  })

  it("folds piece by piece to the same text as all at once", () => {
    const marks =
      "a e\u0301 \u1112 \u1161 \u11ab \uac00 \u314e \u314f \u3133 \uff76 \uff9e \uffa1 \uffc2 \u00bd \ufb01 \u200b \u00ad \u00a0 \u037a \u0345 \ud83d \ude00 \u06d5 \u0654".split(
        " "
      )
    for (const a of marks)
      for (const b of marks)
        for (const c of marks) {
          const text = a + b + c
          expect(findPrivate(text, { hide: [], terms: {} }).text).toBe(
            foldText(text)
          )
        }
  })
})

describe("sensitiveText", () => {
  it("reads a word beside another script or an invisible character", () => {
    for (const text of ["\u624bsurgery", "surgery\u00adsoon", "s\u200burgery"])
      expect(sensitiveText(text, terms)).toBe(true)
    expect(sensitiveText("surgerys", terms)).toBe(false)
  })
})

describe("readsAsAddress", () => {
  it.each([
    ["avery@localhost", true],
    ["avery @ example . invalid", true],
    ["a v e r y @ x", true],
    ["avery <at> example", true],
    ["avery at example.invalid", true],
    ["Lunch at noon", false],
    ["Meeting at 3.30pm", false],
  ])("%s", (text, is) => {
    expect(readsAsAddress(text)).toBe(is)
  })
})

describe("holdsPassword", () => {
  it.each([
    ["The wifi password is hunterhunter", true],
    ["Your password for the results page is Maple7Lantern.", true],
    ["Passcode: 8841", true],
    ["Your sign-in code is 482913", false],
    ["I forgot my password again", false],
    ["Your password was changed. If this was not you, tell us.", false],
    ["A password is required to open this file", false],
    ["Dinner on Sunday?", false],
  ])("%s: %s", (text, found) => {
    expect(holdsPassword(text)).toBe(found)
  })
})

describe("sentences", () => {
  it("splits at ends and line breaks and loses nothing", () => {
    const text = "One. Two? Three\nFour"
    expect(sentences(text).map((part) => part.text)).toEqual([
      "One. ",
      "Two? ",
      "Three\n",
      "Four",
    ])
  })
})
