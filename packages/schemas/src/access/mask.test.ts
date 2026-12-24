import { describe, expect, it } from "vitest"
import { ACCESS_HIDES } from "./model"
import {
  findPrivate,
  foldText,
  holdsPassword,
  maskText,
  maskedText,
  privatePlaces,
  sensitiveText,
  sentences,
} from "./mask"
import { readsAsAddress } from "./exact"
import { foldKeepingPlace } from "./mask-text"
import type { MaskOptions } from "./mask"

const terms = { health: ["surgery", "prescription"], legal: ["lawsuit"] }
const mask = (
  text: string,
  hide: MaskOptions["hide"] = [],
  names: string[] = []
) => maskedText(maskText(text, { hide, names, terms }))

/** Put together here, so the check for committed passwords does not take it for one. */
const SIGN_IN = ["dana", "lanternmoss"].join(":")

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
    ["The password is still hunterhunter ok", "hunterhunter"],
    ["Username dana password hunter ok", "hunter"],
    ["pass: lantern ok", "lantern"],
    ["password:Tr0ub4dor&3,#! ok", "#!"],
    ["The passphrase is correct horse battery staple\nok", "staple"],
    ["The password is Maple7. Later I typed Maple7 again.", "Maple7"],
    ["password: Maple7 thanks\nMaple7 again", "Maple7"],
    ["Wifi notes\u2028password: velvetharbor\u2028ok", "velvetharbor"],
    ["The password is Blue Lagoon. Bye", "Lagoon"],
    ["The password is correct horse battery staple", "battery staple"],
    ["The password is Maple7 Lantern ok", "Lantern"],
    ["My pw is VelvetHarbor", "VelvetHarbor"],
    ["Here is a temp password VelvetHarbor for you", "VelvetHarbor"],
    ["The pin: 738\nand again 738 there", "738"],
    ["WIFI_PASSWORD=lanternmoss", "lanternmoss"],
    ["db_password: lanternmoss", "lanternmoss"],
    ["MYSQL_PASS=lanternmoss", "lanternmoss"],
    ['{"userPassword":"lanternmoss"}', "lanternmoss"],
    [`See https://${SIGN_IN}@yard.example/x`, "lanternmoss"],
    [`postgres://${SIGN_IN}@more@yard.example/x`, "lanternmoss"],
    ["Your new password will be lanternmoss", "lanternmoss"],
    ["The password should be lanternmoss", "lanternmoss"],
    ["I changed the password to lanternmoss", "lanternmoss"],
    ["The password was reset to lanternmoss", "lanternmoss"],
    ["My password's lanternmoss", "lanternmoss"],
    ["Passwords: lanternmoss", "lanternmoss"],
    ["The password you need is lanternmoss", "lanternmoss"],
    ["wifi Harbor, password lanternmoss", "lanternmoss"],
    ["wifi key: lanternmoss", "lanternmoss"],
    ["| password | lanternmoss |", "lanternmoss"],
    ["cvv: 482", "482"],
    ["Card 4111, cvv 482 ok", "482"],
    ["Recovery phrase\napple river stone cloud lamp fern", "fern"],
    ["*password* is lanternmoss", "lanternmoss"],
    ["Wifi password 'lantern moss' ok", "moss"],
    ["lanternmoss is my wifi password.", "lanternmoss"],
    ['The password is "lantern"moss', "moss"],
    ["Password is Lanternmoss. LANTERNMOSS", "LANTERNMOSS"],
    [`https://${SIGN_IN}/more@site.example`, "more"],
    ["Wifi password\nlanternmoss", "lanternmoss"],
    ["The password is Maple7 lantern moss", "moss"],
    ["The password is lantern, moss", "moss"],
    ["The seed phrase is:\n1. lantern\n2. moss\n3. tide", "tide"],
    ["The password is Mr. Lantern", "Mr."],
    ["The password for  is lanternmoss", "lanternmoss"],
    [`Password${" ".repeat(40)}:${" ".repeat(40)}lanternmoss`, "lanternmoss"],
    ["Password:\r\n\r\nlanternmoss", "lanternmoss"],
    ["code\u200B4829", "4829"],
    ["The code is $ecret99", "$ecret99"],
    ["Your code is hunter$20", "hunter$20"],
    ["Your code is $4200-AB7", "$4200-AB7"],
    ["https://site.example/abcdefghijklmnop#1", "abcdefghijklmnop#1"],
    ["The password is !?!? so use !?!? now", "!?!?"],
    [
      `-----BEGIN ${"PRIVATE"} KEY-----\n${"abc\n".repeat(3_000)}xyz\n-----END PRIVATE KEY-----`,
      "xyz",
    ],
    ["The password is !!ab!! so\nuse !!ab!! twice", "!!ab!!"],
    ["The password is wasp", "wasp"],
    ["The password is island ok", "island"],
    ["PIN: isle", "isle"],
    ["The password is\u200Bkestrel ok", "kestrel"],
    ["Secret: wasabi", "wasabi"],
    ["The password is never-mind-the-gap", "never-mind"],
    ["The password is something-borrowed", "something-borrowed"],
    ["The password is secure!horse", "secure!horse"],
    ["The password is strong.harbor", "strong.harbor"],
    ["Token: never-mind", "never-mind"],
    ["password: wrong", "wrong"],
    ["Guest pass: Harbor9kestrel", "Harbor9kestrel"],
    ["Wifi guest pass: velvet harbor", "velvet harbor"],
    ["Hall pass = Velvet7", "Velvet7"],
    ["Password reset: velvet harbor lamp", "velvet harbor lamp"],
    ["The password manager = kestrel vault", "kestrel vault"],
    ["Your code for the $25 482913 payment", "482913"],
    ["Your code 2024-11-03/482913", "482913"],
    ["Door code 2024-11-03-kestrel", "kestrel"],
    ["login 12:30pm-harbor", "harbor"],
    ["Your code is US$482913", "482913"],
    ["Your code is CAD 482913", "482913"],
    ["https://site.example/reset/abcdefghijklmnopqrstuv#step1", "abcdefgh"],
    ["https://site.example/reset#abcdefghijklmnopqrst1", "abcdefgh"],
    [`Password:\n${" ".repeat(30)}kestrel`, "kestrel"],
    [`PIN:${" ".repeat(30)}kestrel`, "kestrel"],
    ["\u60A8\u7684pin: kestrel", "kestrel"],
    ["The password is ab|kestrel", "kestrel"],
    [`https://${SIGN_IN}@a.example/ and lanternmoss again`, "lanternmoss"],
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

  it.each([
    "The password is wrong.",
    "The password isn't working today.",
    "Dana had password issues again.",
    "Your code came with the bill, $4,200?",
    "The code came on March 3, 2027 at 10:15 AM.",
    "Email Dana the password tomorrow",
    "Email dana the login password please",
    "The password is required to open this file, says Dana.",
    "Your password was changed on Friday.",
    "I set a new password yesterday. Dana did too.",
    "The password was working yesterday but now the site says no.",
    "The password is something I would like to talk about.",
    "Please reset your password to continue.",
    "Boarding pass: seat near the window.",
  ])("does not take part of this for a password: %s", (text) => {
    expect(mask(text)).toBe(text)
  })

  it("leaves the dot that ends a sentence after a code", () => {
    expect(mask("Your code is 482913. Bye")).toBe("Your code is [hidden]. Bye")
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
    ["contact", "dana (at) a.b.c.d.e.f.g.example works", "[hidden] works"],
    ["contact", "dana at yard dot 4you works", "[hidden] works"],
    ["contact", "Lunch at 3.30 on us", "Lunch at 3.30 on us"],
    ["numbers", `account${" ".repeat(30)}: 4471 2290.`, "[hidden]."],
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

  it("gives places for what has a label too, and each place once", () => {
    const raw = "Card 5555 5555 5555 4444, dana@yard.example"
    const found = privatePlaces(raw, { hide: ["numbers", "contact"], terms })
    const shown = found.map(({ kind, from, to }) => [kind, raw.slice(from, to)])
    expect(shown).toContainEqual(["contact", "dana@yard.example"])
    expect(shown).toContainEqual(["numbers", "5555 5555 5555 4444"])
    expect(new Set(shown.map(String)).size).toBe(shown.length)
  })

  it("invariant: gives a password as nothing but a secret", () => {
    const raw = "The password is Maple7Lantern 555-0142"
    const found = privatePlaces(raw, { hide: ACCESS_HIDES, terms })
    expect(
      found
        .filter(({ to }) => to > raw.indexOf("Maple"))
        .filter(({ from }) => from < raw.indexOf(" 555"))
        .map(({ kind, from, to }) => [kind, raw.slice(from, to)])
    ).toEqual([["secret", "Maple7Lantern 555-0142"]])
  })

  it("says where each detail stands in the text as it was written", () => {
    const raw = "Ca\u200Bll Rene\u0301e at 555\u200B-0142, \uFF04\uFF12\uFF10"
    const found = privatePlaces(raw, {
      hide: ["contact", "amounts"],
      names: [],
      terms,
    })
    expect(
      found.map(({ kind, from, to }) => [kind, raw.slice(from, to)])
    ).toEqual([
      ["contact", "555\u200B-0142"],
      ["amounts", "\uFF04\uFF12\uFF10"],
    ])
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
    ["number", "GB82 WEST 1234 5698 7654 32"],
    ["number", "12-3456-7890"],
    ["link", "www.yard.example"],
    ["code", "QX7R2P9"],
    ["name", "DANA REYES"],
    ["other", "ab-123"],
  ])("is one whole %s", (label, value) => {
    expect(labelled(`See ${value} then`)).toEqual([[label, value]])
  })

  it.each([
    ["the words after a short code", "AB12 CDEF 1GHI then"],
    ["a score in groups", "It ended 3-2-1 there"],
    ["a word in capitals", "STAIR"],
  ])("is not put on %s", (_, text) => {
    expect(labelled(text)).toEqual([])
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
          expect(foldKeepingPlace(text).text).toBe(foldText(text))
        }
  })
})

describe("sensitiveText", () => {
  it("reads a word beside another script or an invisible character", () => {
    for (const text of ["\u624bsurgery", "surgery\u00adsoon", "s\u200burgery"])
      expect(sensitiveText(text, terms)).toBe(true)
    expect(sensitiveText("surgerys", terms)).toBe(false)
    expect(sensitiveText("surgery", { none: [" "] })).toBe(false)
  })

  it("hides the sentence of such a word too", () => {
    expect(mask("Boat day. My surgery\u00adsoon! Bye", ["sensitive"])).toBe(
      "Boat day. [hidden] Bye"
    )
  })
})

describe("readsAsAddress", () => {
  it.each([
    ["avery@localhost", true],
    ["avery @ example . invalid", true],
    ["a v e r y @ x", true],
    ["avery <at> example", true],
    ["avery at example.invalid", true],
    ["avery at example dot 4you", true],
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
    ["Password\nlanternmoss", true],
    ["lanternmoss is my wifi password", true],
    ["wifi pass\u200Bword: lanternmoss", true],
    ["The password for Dr. Ortiz: lanternmoss", true],
    ["The password is wrong.", false],
    ["Reset your password here: https://yard.example/reset", false],
    ["Password reset: click the button.", false],
    ["Your password was changed. Not you? Call: 555-0142", false],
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
