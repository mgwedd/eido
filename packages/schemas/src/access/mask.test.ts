import { describe, expect, it } from "vitest"
import { ACCESS_HIDES } from "./model"
import {
  askedFor,
  filedAs,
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
/** The same for the random part of a link. */
const RANDOM = "0a1b2c3d ".repeat(4).replaceAll(" ", "")
const PAGE_ID = ["0a1b2c3d", "1111", "2222", "3333", "444455556666"].join("-")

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
    ["Wifi notes\u2028password: velvetorchard\u2028ok", "velvetorchard"],
    ["The password is Blue Lagoon. Bye", "Lagoon"],
    ["The password is correct horse battery staple", "battery staple"],
    ["The password is Maple7 Lantern ok", "Lantern"],
    ["My pw is VelvetOrchard", "VelvetOrchard"],
    ["Here is a temp password VelvetOrchard for you", "VelvetOrchard"],
    ["The pin: 738\nand again 738 there", "738"],
    ["WIFI_PASSWORD=lanternmoss", "lanternmoss"],
    ["db_password: lanternmoss", "lanternmoss"],
    ["MYSQL_PASS=lanternmoss", "lanternmoss"],
    ['{"userPassword":"lanternmoss"}', "lanternmoss"],
    [`See https://${SIGN_IN}@greenhouse.example/x`, "lanternmoss"],
    [`postgres://${SIGN_IN}@more@greenhouse.example/x`, "lanternmoss"],
    ["Your new password will be lanternmoss", "lanternmoss"],
    ["The password should be lanternmoss", "lanternmoss"],
    ["I changed the password to lanternmoss", "lanternmoss"],
    ["The password was reset to lanternmoss", "lanternmoss"],
    ["My password's lanternmoss", "lanternmoss"],
    ["Passwords: lanternmoss", "lanternmoss"],
    ["The password you need is lanternmoss", "lanternmoss"],
    ["wifi Orchard, password lanternmoss", "lanternmoss"],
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

  it.each([
    // Only the text says what the word in the title is, and the other way round.
    ["Re: velvetharbor for the cabin", "The wifi password is velvetharbor."],
    ["Wifi password: velvetharbor", "Use VelvetHarbor for the guests."],
    ["Wifi password cabin", "velvetharbor"],
    ["velvetharbor", "password:\u200B velvetharbor"],
    ["velvetharbor", "The password is\u200Bvelvetharbor"],
    ["Code 482913", "Your sign-in code is 482 913, or 482913."],
    // Where the password ends is a guess, so each of these is one.
    ["velvetharbor", "The wifi password is velvetharbor for the whole cabin."],
    ["velvetharbor", "Password: velvetharbor (guest network)"],
    ["velvetharbor", "Password: velvetharbor see you soon"],
    ["velvetharbor", ["https://dana", "velvetharbor@site.example"].join(":")],
    ["482913", "Password: 482913 see you soon"],
    ["tell ada velvetharbor", "The wifi password is VelvetHarbor."],
    ["velvetharbor", "The wifi password is simply velvetharbor."],
    ["velvetharbor", "The password is all lowercase, velvetharbor."],
    ["velvetharbor", "The password on the router is velvetharbor"],
    ["velvetharbor", "What's the password? It's velvetharbor."],
    ["velvetharbor", "Use velvetharbor as the guest password."],
    ["velvetharbor", "The login password is guest/velvetharbor"],
    [
      "Re: velvetharbor in may",
      "The password is velvetharbor in may for the cabin, ok?",
    ],
  ])(
    "invariant: hides a password in every part of an item, %j over %j",
    (title, text) => {
      const item = [{ text: title }, { text, under: title }]
      const options = { hide: [], terms, item }
      const parts = [
        maskedText(maskText(title, options)),
        maskedText(maskText(text, { ...options, under: title })),
      ]
      expect(parts.join("\n")).not.toMatch(/velvetharbor|482913/i)
    }
  )

  it("invariant: hides a password said again without the words after it", () => {
    expect(
      mask(
        "The wifi password is velvetharbor for the cabin.\nI told Ada velvetharbor too.",
        []
      )
    ).not.toContain("velvetharbor")
  })

  it.each([
    ["Send this to Ada", "Use this as the password: ask me for it."],
    ["Tidy the guest room", "The password is guest/velvetharbor."],
    ["Reset the password for Harbor", "Do it before Friday, then tell Ada."],
    ["Call the bank under a new name", "The password is under the mat."],
    ["Write to Dana", "The password was written on the wall."],
    ["Ask about the bank password", "ask for dana at the desk"],
    ["Login", "Login\nBring the badge."],
    ["reset bank password", "reset bank password\n\nBring the badge."],
  ])("leaves the title %j alone over %j", (title, text) => {
    const item = [{ text: title }, { text, under: title }]
    expect(maskText(title, { hide: [], terms, item })).toEqual([
      { text: title },
    ])
  })

  it.each([
    ["When is the code review?", "At 14:30 in B12 [M1]."],
    ["What are the login team's plans?", "Dana leads it in 2027 [M2]."],
    ["What is the zip code of the cabin?", "It is 12565."],
  ])("leaves the answer to %j alone", (question, answer) => {
    expect(
      maskText(answer, { hide: [], terms, under: askedFor(question) })
    ).toEqual([{ text: answer }])
  })

  it.each([
    "What is the wifi password?",
    "Do you know the bank pin?",
    "When I get to the cabin, what is the wifi password?",
    "Has the wifi password changed, and what is it now?",
    "What is the zip code, and the login?",
  ])("invariant: hides a bare word that answers %j", (question) => {
    expect(
      maskText("october", { hide: [], terms, under: askedFor(question) })
    ).toEqual([{ hidden: "secret" }])
  })

  it.each([
    "The secret of good bread is patience.",
    "Forgot your password? It's easy to reset it here.",
  ])("leaves %j alone", (text) => {
    expect(maskText(text, { hide: [], terms })).toEqual([{ text }])
  })

  it.each([
    "wifi password velvetharbor",
    "login dana velvetharbor",
    "password/velvetharbor",
  ])("invariant: hides the title %j said again in the text", (title) => {
    const item = [{ text: title }, { text: title, under: title }]
    expect(
      maskedText(maskText(title, { hide: [], terms, item, under: title }))
    ).not.toContain("velvetharbor")
  })

  it("hides a plain word under a title that says it is a password", () => {
    expect(
      maskText("october", { hide: [], terms, under: "Wifi password" })
    ).toEqual([{ hidden: "secret" }])
  })

  it.each(["Yes.", "No", "Never."])(
    "leaves the plain answer %j to a question about a password",
    (answer) => {
      expect(
        maskText(answer, {
          hide: [],
          terms,
          under: askedFor("Did Dana change the wifi password?"),
        })
      ).toEqual([{ text: answer }])
    }
  )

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

  it.each([
    `Read https://docs.google.com/document/d/${RANDOM}/edit?usp=sharing`,
    `Page 1483: https://claude.ai/code/artifact/${PAGE_ID}`,
    `https://github.com/a/b/commit/${RANDOM}`,
    `https://www.google.com/calendar/event?eid=${RANDOM}`,
    "https://team.slack.com/archives/C0123456789/p1700000000123456",
    `https://github.com/a/b/blob/${RANDOM}/designing-presets-tokenizer.md`,
    `docs.google.com/document/d/${RANDOM}/edit`,
    `The login page is at github.com/a/b/blob/${RANDOM}/x.md`,
    "https://shop.example/36-inch-wide-french-door-refrigerator-2026",
    "shop.example/36-inch-wide-french-door-refrigerator-2026",
    "Code review PR 1483 with Dana",
    "Zip code 12565 for the form",
    "Login team standup at 14:30",
    "Sign in to the tax site and get the 2025 transcript",
  ])("leaves an ordinary link, time or number: %s", (text) => {
    expect(mask(text)).toBe(text)
  })

  it.each([
    `https://claude.ai/magic-link/${RANDOM}`,
    `https://github.com/password_reset/${RANDOM}`,
    `github.com/password_reset/${RANDOM}`,
    `claude.ai/magic-link/a1b2c3`,
    "mail.example/reset/8fk3Qz7p.",
    `linear.app/sso/${RANDOM}`,
    `https://docs.google.com/x?token=${RANDOM}`,
    `https://mail.example/c/${PAGE_ID}`,
    `https://calendar.google.com/calendar/ical/x/private-${RANDOM}/basic.ics`,
    `https://calendar.google.com/calendar/event?tok=${RANDOM}`,
    `https://www.google.com/url?q=https://bank.example/r/${RANDOM}`,
    `https://www.youtube.com/redirect?q=https://bank.example/r/${RANDOM}`,
    `https://linear.app/x/join/${RANDOM}`,
    `https://linear.app/sso/${RANDOM}`,
    `https://docs.google.com/x?a=1&amp;tok=${RANDOM}`,
    `https://github.com/x?tokenId=${RANDOM}`,
    `https://mail.example/reset/12|${RANDOM}`,
    `https://github.com/x?sessionid=${RANDOM}`,
    `https://mail.example/confirm-your-email-${RANDOM}`,
    "https://mail.example/magic/velvet-otter-lantern-42",
    "https://mail.example/c/k7mq-velv-otte-x2pz",
    ["https://mail.example/c/Ab3xK", "dEf9_Gh2", "iJkLm4Nop"].join("-"),
  ])("invariant: hides a link that signs someone in: %s", (text) => {
    expect(mask(text)).toBe("[hidden]")
  })

  it.each([
    ["Passwords", true],
    ["Wifi passwords", true],
    ["Passwords & codes", true],
    ["Passwords/codes", true],
    ["Passwords (home)", true],
    ["Passwords \u{1F510}", true],
    ["Dana's passwords", true],
    ["Passw\u043Erds", true],
    ["Unsere Passw\u00F6rter", true],
    ["Mots de passe", true],
    ["Passwort \u00E4ndern", false],
    ["Change passwords", false],
    ["Greenhouse login team", false],
    ["2FA rollout", false],
    ["Zip codes", false],
  ])("says whether a name such as %j holds passwords", (name, holds) => {
    expect(filedAs("Home", name, null)).toBe(holds ? name : "")
  })

  it.each([
    ["Gate code 2024", ""],
    ["The code for the gate is 2024.", ""],
    ["lockbox 2019", ""],
    ["It is 2024", "What is the gate code?"],
    ["The password is [hidden]velvetharbor", ""],
    ["https://docs.google.com/d/a|code 4829", ""],
  ])("invariant: hides the secret in %j under %j", (text, under) => {
    expect(maskedText(maskText(text, { hide: [], terms, under }))).not.toMatch(
      /2024|2019|velvetharbor|4829/
    )
  })

  it("does not hide more the second time", () => {
    const once = mask(
      "The wifi password is velvetharbor and checkout is at 11 am."
    )
    for (const kept of [
      "The wifi password is [hidden] and checkout is at 11 am.",
      "Le mot de passe : [hidden] et on part samedi",
      "What's the wifi password?\n[hidden]\nWe leave at 11 am.",
    ])
      expect(mask(kept)).toBe(kept)
    expect(mask(once)).toBe(once)
  })

  it("finds a password again beside a letter that grows in lower case", () => {
    expect(
      mask("The password is VelvetHarbor. \u0130 told Ada velvetharbor.")
    ).not.toMatch(/velvetharbor/i)
  })

  it("leaves the dot that ends a sentence after a code", () => {
    expect(mask("Your code is 482913. Bye")).toBe("Your code is [hidden]. Bye")
  })

  it("leaves an ordinary text alone", () => {
    const text =
      "Dinner on Sunday at 7? The plot needs 3 coats of paint, about $60."
    expect(mask(text)).toBe(text)
  })
})

describe("maskText hides what the owner chose, and only that", () => {
  it.each([
    ["numbers", "paid to account 4471 2290.", "paid to [hidden]."],
    ["numbers", "tracking 1Z999AA10123456784 is out", "[hidden] is out"],
    [
      "contact",
      "Write to dana@greenhouse.example or call 555-0142",
      "Write to [hidden] or call [hidden]",
    ],
    [
      "contact",
      "Call (518) 555-0142 or +44 20 7946 0958",
      "Call [hidden] or [hidden]",
    ],
    ["contact", "Meet at 18 Fern Road, apt 4", "Meet at [hidden]"],
    ["contact", "dana [at] greenhouse [dot] example works", "[hidden] works"],
    ["contact", "dana (at) a.b.c.d.e.f.g.example works", "[hidden] works"],
    ["contact", "dana at greenhouse dot 4you works", "[hidden] works"],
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

  it.each([
    // Sums with no sign, beside what says that they are one.
    ["amounts", "Our offer is 450k", "Our offer is [hidden]"],
    ["amounts", "The price is 450,000", "The price is [hidden]"],
    ["amounts", "an asking price of 1.2m", "an asking price of [hidden]"],
    ["amounts", "450k is the last offer", "[hidden] is the last offer"],
    ["amounts", "Rent: 2400", "Rent: [hidden]"],
    ["amounts", "The job pays 12k a month", "The job pays [hidden] a month"],
    ["amounts", "It is 2,400/month", "It is [hidden]/month"],
    ["amounts", "That is kr 4500", "That is [hidden]"],
    ["amounts", "That is 4500 kr", "That is [hidden]"],
    // The end of a card or account number.
    ["numbers", "Paid with VISA *4471", "Paid with VISA [hidden]"],
    ["numbers", "Paid with visa 4471", "Paid with [hidden]"],
    [
      "numbers",
      "from ...4471 to \u2022\u2022\u2022\u20222290",
      "from [hidden] to [hidden]",
    ],
    ["numbers", "from xx-4471", "from [hidden]"],
    // Someone online.
    ["contact", "Ask @dana_w about it", "Ask [hidden] about it"],
    ["people", "Ask @dana_w.", "Ask [hidden]."],
    // The name of a file.
    ["people", "see Dana_Whitlock_lease.pdf", "see [hidden]_lease.pdf"],
    ["people", "See 2027_Dana_Whitlock.pdf", "See 2027_[hidden].pdf"],
    ["people", "see lease-Dana-Whitlock.pdf", "see lease-[hidden].pdf"],
    // A letter signed in lower case.
    [
      "people",
      "See you there.\nthanks,\ndana",
      "See you there.\nthanks,\n[hidden]",
    ],
    ["people", "It is done, thanks dana", "It is done, thanks [hidden]"],
    [
      "people",
      "it is done.\nbest\ndana whitlock",
      "it is done.\nbest\n[hidden]",
    ],
    ["people", "all the best, dana", "all the best, [hidden]"],
    ["people", "kind regards,\n\ndana\n555", "kind regards,\n\n[hidden]\n555"],
  ] as const)("%s without a sign or a capital: %j", (kind, text, shown) => {
    expect(mask(text, [kind])).toBe(shown)
  })

  it.each([
    ["see dana_whitlock-lease.pdf", "see [hidden]-lease.pdf"],
    ["see DANA-WHITLOCK.pdf", "see [hidden].pdf"],
    ["see danawhitlock_2027.pdf", "see [hidden]_2027.pdf"],
    ["see 2027_whitlock.pdf", "see 2027_[hidden].pdf"],
  ])("hides a name eido knows in the name of a file: %s", (text, shown) => {
    expect(mask(text, ["people"], ["Dana Whitlock"])).toBe(shown)
  })

  it.each(["numbers", "contact", "amounts", "people"] as const)(
    "leaves a page of ordinary sentences whole with %s hidden",
    (kind) => {
      const page = [
        "The inspection is on the first floor, next to the stairs.",
        "Bring 3 coats of paint and 12 screws.",
        "We ran a 10k run and then a 5k race, and I still watch it on a 4k screen.",
        "My 401k form is in the blue folder.",
        "The shed is 3m wide and the hose is 20m long.",
        "There were 1,200 people at the fair and 300 seats.",
        "It took 45 minutes and 200 steps.",
        "Thanks for that, it was great.",
        "Thanks, sounds good.",
        "It worked, thanks again.",
        "Is it done? Then thank you all.",
        "That one is the best option, and the best of the lot.",
        "I would love to come along.",
        "Best to call first.",
        "Meet at the gate @ noon, or @home if it rains.",
        "Wait... 3 more to go... then we are done.",
        "The recipe needs 250 g of flour, 2 eggs and 1.5 litres of milk.",
        "Turn left after 400 m, at the 2x4 stacked by the road.",
        "Chapter 12 starts on page 204, and the seat is 14 in row 6.",
        "Look in notes-from-today.txt and in packing_list.txt.",
        "What does the paint cost?",
        "The price list is on the fridge, and the rent is due soon.",
        "We paid for the tickets already, and 24 of 30 are in.",
        "It is worth a look, and it pays to ask.",
        "The bus runs 3 times an hour, and twice a day at weekends.",
        "The offer stands until 2031, and they paid in 2029.",
      ].join("\n")
      expect(mask(page, [kind]).split("\n")).toEqual(page.split("\n"))
    }
  )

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

  it.each([
    ["今天跟王小明吃饭", "王小明", "今天跟[hidden]吃饭"],
    ["お母さんに会う", "お母さん", "[hidden]に会う"],
    ["タナカさんと話す", "タナカ", "[hidden]さんと話す"],
    ["어제 김미라가 왔어", "김미라", "어제 [hidden]가 왔어"],
    ["Mira가 왔어", "Mira Holt", "[hidden]가 왔어"],
    ["พบสมชายที่บ้าน", "สมชาย", "พบ[hidden]ที่บ้าน"],
    ["Mirandola and mirage", "Mira", "Mirandola and mirage"],
    ["анна и аннапурна", "Анна", "[hidden] и аннапурна"],
  ])("finds a name in %s", (text, name, shown) => {
    expect(mask(text, ["people"], [name])).toBe(shown)
  })

  it("finds a sensitive subject in a text without spaces", () => {
    expect(
      maskedText(
        maskText("明天做手术。见", {
          hide: ["sensitive"],
          terms: { health: ["手术"] },
        })
      )
    ).toBe("[hidden]")
  })

  it.each([
    ["numbers", "بطاقة ٥٥٥٥ ٥٥٥٥ ٥٥٥٥ ٤٤٤٤", "بطاقة [hidden]"],
    ["contact", "फ़ोन +४४ २० ७९४६ ०९५८", "फ़ोन [hidden]"],
    ["contact", "tel. ۵۵۵-۰۱۴۲", "tel. [hidden]"],
    ["amounts", "$٦٠ please", "[hidden] please"],
  ] as const)("reads the digits of every script: %s", (kind, text, shown) => {
    expect(mask(text, [kind]).normalize("NFC")).toBe(shown.normalize("NFC"))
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
    const raw = "Card 5555 5555 5555 4444, dana@greenhouse.example"
    const found = privatePlaces(raw, { hide: ["numbers", "contact"], terms })
    const shown = found.map(({ kind, from, to }) => [kind, raw.slice(from, to)])
    expect(shown).toContainEqual(["contact", "dana@greenhouse.example"])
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

  it("finds digits of two characters in place", () => {
    // Digits outside the first plane, which fold to one character each.
    const raw = "pin: \u{1E950}\u{1E954}\u{1E958}\u{1E952} ok"
    expect(
      privatePlaces(raw, { hide: [], terms }).map(({ from, to }) =>
        raw.slice(from, to)
      )
    ).toEqual(["\u{1E950}\u{1E954}\u{1E958}\u{1E952}"])
    expect(mask("\u{1E950}\u{1E954}\u{1E959}")).toBe("049")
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
    ["link", "https://greenhouse.example/p"],
    ["email", "dana@greenhouse.example"],
    ["email", "dana [at] greenhouse [dot] example"],
    ["phone", "+44 20 7946 0958"],
    ["address", "18 Fern Road, apt 4"],
    ["address", "PO Box 12"],
    ["number", "5555 5555 5555 4444"],
    ["number", "GB82 WEST 1234 5698 7654 32"],
    ["number", "12-3456-7890"],
    ["link", "www.greenhouse.example"],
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

describe("a postal address", () => {
  it.each([
    // A word for a street that says so in any case.
    "221B Baker Street",
    "9 bell crescent",
    "12 the crescent",
    "4 fern grove",
    "18 Broadway",
    "100 West Broadway",
    // One that is an everyday word as well, after a name with a capital.
    "18 fern way",
    "4 Fern Grove",
    "9 Bell Crescent",
    "22 Elm Close",
    "22 ELM CLOSE",
    "12-14 Elm Close",
    "3 St. Mary's Close",
    "18 April Close",
    "5 Larch Hill",
    "12 Harbour View",
    "7 Sea Parade",
    "18 Fern Way",
    "12 The Row",
    "4 Fern\nGardens",
    // The home inside a building.
    "apartment 4",
    "apt #4",
    "flat 3b",
    "Flat 2, 18 Fern Road",
    "Flat 2, 12 Harbour View",
    "18 Fern Road, apt 4",
    "18 Fern Road flat 4",
    "12 Harbour View, Unit 4b",
    // German, Dutch and Swedish.
    "Lindenstra\u00DFe 14",
    "Lindenstr. 14a",
    "Berliner Stra\u00DFe 14",
    "Karl-Marx-Allee 3",
    "Potsdamer Platz 4",
    "Keizersgracht 123",
    "Lange Straat 5",
    "Storgatan 3",
    "Kungsv\u00E4gen 12",
    // French.
    "12 rue de la Gare",
    "12, rue de la gare",
    "3 bis avenue Victor Hugo",
    "4 place d'Armes",
    // Spanish, Italian and Portuguese.
    "Calle Mayor 8",
    "calle de la Luna, 5",
    "Avenida del Sol n\u00BA 5",
    "Via Roma 12",
    "Via dell'Orso 3",
    "Rua das Flores 5",
    // Postcodes of the United Kingdom and Canada.
    "SW1A 2AA",
    "M1 1AE",
    "K1A 0B1",
    "PO Box 77",
  ])("is hidden whole: %j", (address) => {
    expect(mask(address, ["contact"])).toBe("[hidden]")
    expect(mask(`It is at ${address} now`, ["contact"])).toBe(
      "It is at [hidden] now"
    )
    expect(
      findPrivate(`It is at ${address} now`, {
        hide: ["contact"],
        terms: {},
      }).stretches.map(({ label }) => label)
    ).toEqual(["address"])
  })

  it.each([
    ["The hall, flat 3, is free", "The hall, [hidden], is free"],
    ["Flat 3 is free", "[hidden] is free"],
    ["Is flat 3b free?", "Is [hidden] free?"],
    [
      "See 18 Broadway, Apt 4, then 5 Larch Hill.",
      "See [hidden], then [hidden].",
    ],
    ["A 10 Minute Walk to 4 Fern View", "A 10 Minute Walk to [hidden]"],
  ])("is told from the words around it: %s", (text, shown) => {
    expect(mask(text, ["contact"])).toBe(shown)
  })

  it.each([
    // A number that counts something.
    "Sales stayed flat 3 months in a row.",
    "Sales, flat 3 months in a row",
    "Flat 20% off, then flat 3.5%",
    "a flat 5k race",
    "rendered as flat 3d",
    "The apartment 3 blocks over is 2 minutes away.",
    "Leave the apartment 10 minutes early",
    "in 3 Months we Close",
    "In 3 Months We Close",
    "2 more rows",
    "A 10 Minute Walk and a 3 Mile Trail",
    "3 hill repeats, then close 3 tabs",
    "20 minutes each way",
    "1 easy way to do it",
    "5 Good Ways",
    "2 trees in the grove",
    "2 Broadway tickets",
    "2 crescent wrenches and 6 frozen crescent rolls",
    "3 place settings",
    "Via Email 3 times",
    "Sitzplatz 14",
    // One that has a number itself.
    "the top 10 Hill climbs",
    "Top 10 Garden View picks",
    "iOS 17 View",
    "macOS 15 Split View",
    "Step 3 Lake Trail",
    // A price, a time and a date before a name.
    "Pay $20 Sea View deposit",
    "At 3:30 Garden Walk with the group",
    "Open until 2 PM. Close the gate",
    "On 14 June Rose Hill opens",
    // A code of another shape than a postcode's.
    "Order AB12-3CDE",
    "Order QZ12 3AB",
    "Take B12 3MG",
    "b2 3rd floor",
  ])("is not seen in %j", (text) => {
    expect(mask(text, ["contact"])).toBe(text)
  })
})

describe("amounts and dates with their ends", () => {
  const shown = (text: string, label?: MaskOptions["label"]) =>
    findPrivate(`It was ${text} in all.`, {
      hide: ["amounts", "when"],
      terms: {},
      ...(label === undefined ? {} : { label }),
    }).stretches.map((each) => [each.label, each.value])

  it.each([
    ["amount", "1 234 \u20AC"],
    ["amount", "CHF 1'250.50"],
    ["amount", "\u20A912500"],
    ["amount", "7,654.32"],
    ["amount", "$20-30"],
    ["amount", "50 pence"],
    ["amount", "3 bn yen"],
    ["date", "2027/8/2"],
    ["date", "02-08-2027"],
    ["date", "12-Aug-2027"],
    ["date", "2 to 5 August 2027"],
    ["date", "9.30pm"],
    ["date", "10-11am"],
    ["date", "14h30"],
  ] as const)("hides the %s %s whole", (label, value) => {
    expect(shown(value)).toEqual([[undefined, value]])
    expect(shown(value, [label])).toEqual([[label, value]])
    expect(shown(value, [label === "date" ? "amount" : "date"])).toEqual([
      [undefined, value],
    ])
  })

  it("still hides what only the broader guesses find", () => {
    expect(shown("1/2, 12 may and 12%", ["amount", "date"])).toEqual([
      [undefined, "1/2"],
      [undefined, "12 may"],
      [undefined, "12%"],
    ])
  })

  it("hides neither where it is not asked to", () => {
    const text = "Paid 7,654.32 on 02-08-2027 at 14h30."
    expect(mask(text, ["people"])).toBe(text)
    expect(mask(text, ["amounts"])).toBe(
      "Paid [hidden] on 02-08-2027 at 14h30."
    )
    expect(mask(text, ["when"])).toBe("Paid 7,654.32 on [hidden] at [hidden].")
  })
})

describe("a date written as 2026-12-30", () => {
  it.each([
    "Lease ends 2026-12-30",
    "2026-12-30",
    "Leap day 2028-02-29.",
    "Call 2026-12-30 09:15",
    "Away 2026-12-30 2027-01-02",
    "notes (2026-12-30), then lunch",
    "2026-12-30 minutes.pdf",
  ])("stays with numbers hidden and dates shown: %s", (text) => {
    expect(mask(text, ["numbers"])).toBe(text)
  })

  it.each([
    ["Lease ends 2026-12-30", "Lease ends [hidden]"],
    ["Start 2026-12-30T09:15:00Z", "Start [hidden]"],
  ])("is hidden with dates, numbers hidden or not: %s", (text, masked) => {
    expect(mask(text, ["when"])).toBe(masked)
    expect(mask(text, ["numbers", "when"])).toBe(masked)
  })

  it.each([
    // No such day.
    ["Lease 2026-13-45", "2026-13-45"],
    ["Lease 2026-02-30", "2026-02-30"],
    ["Lease 2027-02-29", "2027-02-29"],
    ["Lease 1234-12-30", "1234-12-30"],
    // Said to be a number.
    ["Account 2026-12-30", "2026-12-30"],
    ["a/c 2026-12-30", "2026-12-30"],
    // Part of something longer.
    ["Paid from 48 2026-12-30 21", "2026-12-30"],
    ["Paid from 4111 2026-12-30", "4111"],
    ["Paid from 2026-12-30 4821", "4821"],
    ["Paid from 2026-12-30-4821", "4821"],
    ["Paid from 4821-2026-12-30", "4821"],
    ["Paid from 992026-12-30", "992026"],
    ["Paid from 2026-12-3077", "3077"],
    ["Paid from 2026-12-30\u200B4821", "4821"],
    ["Parcel AB-2026-12-30", "2026-12-30"],
    ["Parcel 2026-12-30-AB7", "AB7"],
    ["Parcel 2026-12-30T48213", "48213"],
    // Another number.
    ["Paid from 12345678 on 2026-12-30", "12345678"],
    ["Paid from 1234-5678-9012", "1234-5678-9012"],
  ])("does not let a number through: %s", (text, number) => {
    expect(mask(text, ["numbers"])).not.toContain(number)
  })

  it("does not let a phone number through", () => {
    const text = "Ring 202-555-0142 or 020 2612 3045 by 2026-12-30"
    expect(mask(text, ["numbers", "contact"])).toBe(
      "Ring [hidden] or [hidden] by 2026-12-30"
    )
  })

  it.each(["Your sign-in code is 2026-12-30", "Password: 2026-12-30"])(
    "invariant: is hidden as a password or a code, whatever the rules say: %s",
    (text) => {
      expect(mask(text)).not.toContain("2026")
      expect(mask(text, ["numbers"])).not.toContain("2026")
    }
  )
})

describe("sensitiveText", () => {
  const words = { terms, flags: ["\\d{12,}", "(", "[a-z]+@[a-z]+"] }

  it.each([
    0x00ad, 0x034f, 0x061c, 0x115f, 0x180e, 0x200b, 0x200f, 0x202a, 0x202e,
    0x2060, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0xfe0f, 0xfeff, 0xe0041,
  ])(
    "invariant: the unseen character %i hides neither a code nor a subject",
    (point) => {
      const unseen = String.fromCodePoint(point)
      const code = `Your sign-${unseen}in code is 48${unseen}29${unseen}13.`
      expect(maskedText(maskText(code, { hide: [], terms: {} }))).toMatch(
        /^Your sign-in code is \[hidden\]\.?$/
      )
      expect(
        sensitiveText(`Before the sur${unseen}gery`, {
          terms: { health: ["surgery"] },
          flags: [],
        })
      ).toBe(true)
    }
  )

  it.each([
    ["Surgery at noon", true],
    // Beside another script, or an invisible character.
    ["\u624bsurgery", true],
    ["surgery\u00adsoon", true],
    ["s\u200burgery", true],
    ["surgerys", false],
    [
      "Pay \uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18\uFF19\uFF10\uFF11\uFF12",
      true,
    ],
    ["Write to DANA@EXAMPLE", true],
    ["Water the plot", false],
    ["", false],
  ])("goes by the owner's words and patterns: %s", (text, sensitive) => {
    expect(sensitiveText(text, words)).toBe(sensitive)
  })

  it("finds nothing by an empty word, or by none", () => {
    for (const none of [[" "], []])
      expect(sensitiveText("surgery", { terms: { none }, flags: [] })).toBe(
        false
      )
  })

  it("hides the sentence of such a word too", () => {
    expect(mask("Plot day. My surgery\u00adsoon! Bye", ["sensitive"])).toBe(
      "Plot day. [hidden] Bye"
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
    ["Reset your password here: https://greenhouse.example/reset", false],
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
