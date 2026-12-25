import { describe, expect, it } from "vitest"
import { askedFor, filedAs, hideSecrets } from "./mask"

/** Put together here, so the check for committed passwords does not take it for one. */
const SIGN_IN = ["dana", "lanternmoss"].join(":")
/** The same for the random part of a link. */
const RANDOM = "0a1b2c3d ".repeat(4).replaceAll(" ", "")
const PAGE_ID = ["0a1b2c3d", "1111", "2222", "3333", "444455556666"].join("-")

describe("invariant: passwords and codes are hidden", () => {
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
    const shown = hideSecrets(text)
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
    expect(hideSecrets(text)).toContain(secret)
    expect(hideSecrets(text, { under })).not.toContain(secret)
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
      const options = { item }
      const parts = [
        hideSecrets(title, options),
        hideSecrets(text, { ...options, under: title }),
      ]
      expect(parts.join("\n")).not.toMatch(/velvetharbor|482913/i)
    }
  )

  it("invariant: hides a password said again without the words after it", () => {
    expect(
      hideSecrets(
        "The wifi password is velvetharbor for the cabin.\nI told Ada velvetharbor too."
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
    expect(hideSecrets(title, { item })).toBe(title)
  })

  it.each([
    ["When is the code review?", "At 14:30 in B12 [M1]."],
    ["What are the login team's plans?", "Dana leads it in 2027 [M2]."],
    ["What is the zip code of the cabin?", "It is 12565."],
  ])("leaves the answer to %j alone", (question, answer) => {
    expect(hideSecrets(answer, { under: askedFor(question) })).toBe(answer)
  })

  it.each([
    "What is the wifi password?",
    "Do you know the bank pin?",
    "When I get to the cabin, what is the wifi password?",
    "Has the wifi password changed, and what is it now?",
    "What is the zip code, and the login?",
  ])("invariant: hides a bare word that answers %j", (question) => {
    expect(hideSecrets("october", { under: askedFor(question) })).toBe(
      "[hidden]"
    )
  })

  it.each([
    "The secret of good bread is patience.",
    "Forgot your password? It's easy to reset it here.",
  ])("leaves %j alone", (text) => {
    expect(hideSecrets(text, {})).toBe(text)
  })

  it.each([
    "wifi password velvetharbor",
    "login dana velvetharbor",
    "password/velvetharbor",
  ])("invariant: hides the title %j said again in the text", (title) => {
    const item = [{ text: title }, { text: title, under: title }]
    expect(hideSecrets(title, { item, under: title })).not.toContain(
      "velvetharbor"
    )
  })

  it("hides a plain word under a title that says it is a password", () => {
    expect(hideSecrets("october", { under: "Wifi password" })).toBe("[hidden]")
  })

  it.each(["Yes.", "No", "Never."])(
    "leaves the plain answer %j to a question about a password",
    (answer) => {
      expect(
        hideSecrets(answer, {
          under: askedFor("Did Dana change the wifi password?"),
        })
      ).toBe(answer)
    }
  )

  it("leaves a sentence under such a title", () => {
    const text = "Ask Dana, who set it up. It is on the router."
    expect(hideSecrets(text, { under: "Wifi password" })).toBe(text)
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
    expect(hideSecrets(text)).toBe(text)
  })

  it.each([
    `Read https://docs.google.com/document/d/${RANDOM}/edit?usp=sharing`,
    `Page 1483: https://claude.ai/code/artifact/${PAGE_ID}`,
    `https://github.com/a/b/commit/${RANDOM}`,
    `https://www.google.com/calendar/event?eid=${RANDOM}`,
    "https://team.slack.com/archives/C0123456789/p1700000000123456",
    `https://github.com/a/b/blob/${RANDOM}/designing-presets-tokenizer.md`,
    "https://shop.example/36-inch-wide-french-door-refrigerator-2026",
    "Code review PR 1483 with Dana",
    "Zip code 12565 for the form",
    "Login team standup at 14:30",
    "Sign in to the tax site and get the 2025 transcript",
  ])("leaves an ordinary link, time or number: %s", (text) => {
    expect(hideSecrets(text)).toBe(text)
  })

  it.each([
    `https://claude.ai/magic-link/${RANDOM}`,
    `https://github.com/password_reset/${RANDOM}`,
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
    expect(hideSecrets(text)).toBe("[hidden]")
  })

  it.each([
    ["Passwords", true],
    ["Wifi passwords", true],
    ["Passwords & codes", true],
    ["Passwords/codes", true],
    ["Passwords (home)", true],
    ["Passwords \u{1F510}", true],
    ["Dana's passwords", true],
    ["Change passwords", false],
    ["Okta login team", false],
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
    expect(hideSecrets(text, { under })).not.toMatch(
      /2024|2019|velvetharbor|4829/
    )
  })

  it("does not hide more the second time", () => {
    const once = hideSecrets(
      "The wifi password is velvetharbor and checkout is at 11 am."
    )
    const kept = "The wifi password is [hidden] and checkout is at 11 am."
    expect(hideSecrets(kept)).toBe(kept)
    expect(hideSecrets(once)).toBe(once)
  })

  it("finds a password again beside a letter that grows in lower case", () => {
    expect(
      hideSecrets("The password is VelvetHarbor. \u0130 told Ada velvetharbor.")
    ).not.toMatch(/velvetharbor/i)
  })

  it("leaves the dot that ends a sentence after a code", () => {
    expect(hideSecrets("Your code is 482913. Bye")).toBe(
      "Your code is [hidden]. Bye"
    )
  })

  it("leaves an ordinary text alone", () => {
    const text =
      "Dinner on Sunday at 7? The plot needs 3 coats of paint, about $60."
    expect(hideSecrets(text)).toBe(text)
  })
})
