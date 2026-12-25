import { afterEach, describe, expect, it } from "vitest"
import type { AccessAct } from "@eido/schemas"
import { passkeyApprover, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { propose } from "../intents"
import { mailRules, openRules } from "./rules.test-support"
import {
  DRAFT_HOLD_WORDS,
  givesSecret,
  HOLD_WORDS,
  holdsSecret,
  judgeEmail,
  looksWeighty,
  plainAddress,
  recipientDomains,
  saidBefore,
} from "./email-rules"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

describe("plainAddress", () => {
  it("takes a bare address and lowers only its domain", () => {
    expect(plainAddress("Ada.Byron+x@Example.COM")).toBe(
      "Ada.Byron+x@example.com"
    )
  })

  it.each([
    "Ada <ada@example.com>",
    "ada@example.com, eve@example.net",
    "ada@example.com\r\nBcc: eve@example.net",
    '"ada"@example.com',
    "ada@example.com (work)",
    "eve%example.net@example.com",
    "@example.com",
    "ada@",
    "ada@localhost",
    "ada@192.0.2.1",
    "ada@[192.0.2.1]",
    "ada@example.com.",
    "ada..b@example.com",
    ".ada@example.com",
    "ada@-example.com",
    "аda@example.com",
    "ada@exаmple.com",
    "ada @example.com",
    `${"a".repeat(65)}@example.com`,
  ])("refuses %j", (text) => {
    expect(plainAddress(text)).toBeUndefined()
  })
})

describe("what a text looks to be about", () => {
  const config = { version: 1, patterns: {}, terms: {} }

  it.each([
    "The deposit is $500",
    "Please find the invoice",
    "We agree to the terms",
    "I'll sign the contract",
    "About my 2025 taxes",
    "Our lawyer will call",
    "I accept your offer",
    "Can you wire it today?",
    "My account is 12345678",
  ])("holds %j", (text) => {
    expect(looksWeighty(text, config)).toBe(true)
  })

  it.each([
    "Could we meet on Saturday at ten?",
    "Thanks for the tour. The kitchen looked great.",
    "Can you confirm that the shop opens at nine?",
  ])("lets %j through", (text) => {
    expect(looksWeighty(text, config)).toBe(false)
    expect(holdsSecret({ subject: "Saturday", body: text })).toBe(false)
  })

  it.each([
    "my password is hunter2",
    "the verification code is 123456",
    "your code is 482913",
    "4111 1111 1111 1111",
    "GB82 WEST 1234 5698 7654 32",
    "078-05-1120",
    "ghp_abcdefghijklmnop1234",
    "QUJD".repeat(20),
    "-----BEGIN KEY-----",
    "Here is the private key",
    "The API-key will follow",
    "one time code to follow",
    "1.2.3.4.5.6.7.8.9.0.1.2",
    "AKIAABCDEFGHIJKL",
    "!-".repeat(120),
    "\uff21".repeat(70),
    "The codes are below: 4471",
    // What only the shared finder knows.
    "The guest wifi is Orchard, pwd VelvetHarbor9",
    "The alarm pin is 4471, please lock up.",
    "Door code: 77 31 90",
    "pw = VelvetHarbor9",
    "Das WLAN-Passwort ist velvetorchard",
    "le mot de passe : velvetorchard",
    "la contrase\u00F1a es velvetorchard",
    "The passw\u043Erd is velvetorchard",
    "What opens the gate? The keypad, 4417",
    // It says nothing but that there is one, and so an email nobody asked for waits.
    "Dein Passwort ist falsch",
  ])("reads %j as a secret, in the text and in the subject", (text) => {
    expect(holdsSecret({ subject: "Saturday", body: text })).toBe(true)
    expect(holdsSecret({ subject: text, body: "See above." })).toBe(true)
  })

  it.each([
    ["Your code", "482913"],
    ["Wifi password", "velvetorchard"],
    ["482913", "The subject is your sign-in code."],
  ])("reads the subject %j and the text %j together", (subject, body) => {
    expect(givesSecret({ subject, body })).toBe(true)
    expect(holdsSecret({ subject, body })).toBe(true)
  })
})

describe("the note on a card", () => {
  it("drops the reason to wait once the owner edited the email", () => {
    expect(saidBefore(`From Claude. ${HOLD_WORDS.secret}`)).toBe(
      "From Claude."
    )
    expect(saidBefore(DRAFT_HOLD_WORDS)).toBeUndefined()
    expect(saidBefore("From Claude.")).toBe("From Claude.")
    expect(saidBefore(null)).toBeUndefined()
  })
})

describe("judgeEmail", () => {
  /** The owner's rules: what holds for every email, and a line for some people or companies. */
  type Rules = { every?: AccessAct; allow?: string[]; ask?: string[] }
  const judge = (
    { every = 2, ...lists }: Rules,
    args: Partial<{
      to: string[]
      cc: string[]
      bcc: string[]
      subject: string
      body: string
      draftId: string
    }> = {}
  ) => {
    current ??= setup()
    return judgeEmail(
      current.db,
      { party: "claude", layers: [mailRules(every, lists)] },
      {
        kind: "email.send",
        args: {
          to: ["ada@example.com"],
          subject: "Saturday",
          body: "Could we meet at ten?",
          ...args,
        },
      },
      current.policy.sensitivity
    )
  }
  /** The owner signs an email that shows example.com as a business; it is not sent. */
  const confirm = () => {
    current ??= setup()
    const { db, policy } = current
    openRules(db, 1)
    const args = { to: ["cy@example.com"], subject: "Hi", body: "Hello" }
    const stored = propose(db, policy, {
      intent: {
        kind: "email.send",
        recipientDomains: recipientDomains(db, args),
        args,
      },
      origin: "reactive",
      party: "claude",
    })
    if (!stored.ok) throw new Error(stored.code)
    passkeyApprover(db)(stored.intentId)
  }

  it("holds a domain the owner was not shown, then a first email to an address there", () => {
    expect(judge({})).toEqual({ go: false, hold: "first_domain" })
    confirm()
    expect(judge({})).toEqual({ go: false, hold: "first_email" })
  })

  it("asks about every email where emails ask, and lets a confirmed company's line go", () => {
    confirm()
    expect(judge({ every: 1 })).toEqual({ go: false, hold: "asks" })
    expect(judge({ every: 1, allow: ["example.com"] })).toEqual({
      go: true,
      rule: "listed",
    })
  })

  it.each([
    [2, 0, "topic_ask"],
    [2, 1, "topic_ask"],
    // It would wait whatever it was about.
    [1, 0, "asks"],
  ] as const)(
    "names the right reason with email at %i and a topic at %i",
    (every, topic, hold) => {
      confirm()
      const rules = mailRules(every, { allow: ["ada@example.com"] })
      if (current === undefined) throw new Error("not set up")
      const { db, policy } = current
      const judged = (thing: string, to: string) =>
        judgeEmail(
          db,
          {
            party: "claude",
            layers: [
              {
                ...rules,
                groups: [
                  ...rules.groups,
                  {
                    id: "health",
                    name: "Health",
                    kind: "topic",
                    about: "doctors and tests",
                    match: [],
                    areas: ["email"],
                  },
                ],
                lines: [...rules.lines, { party: "claude", thing, act: topic }],
              },
            ],
          },
          {
            kind: "email.send",
            args: { to: [to], subject: "Saturday", body: "Is ten fine?" },
          },
          policy.sensitivity
        )
      expect(judged("group:health", "cy@example.com")).toEqual({
        go: false,
        hold,
      })
      // Who it is from beside the topic changes nothing: the topic is what nobody can tell.
      expect(judged("group:health+listed-0", "ada@example.com")).toEqual({
        go: false,
        hold: "topic_ask",
      })
    }
  )

  it("does not let a line for a whole mail provider vouch for everyone there", () => {
    const rules = { allow: ["gmail.com"] }
    expect(judge(rules, { to: ["eve@gmail.com"] })).toEqual({
      go: false,
      hold: "personal",
    })
  })

  it.each(["to", "cc", "bcc"] as const)(
    "holds the whole email for one personal address in %s",
    (field) => {
      confirm()
      expect(
        judge(
          { allow: ["example.com"] },
          {
            [field]: ["ada@example.com", "eve@gmail.com"].slice(
              field === "to" ? 0 : 1
            ),
          }
        )
      ).toEqual({ go: false, hold: "personal" })
    }
  )

  it("holds an address it cannot read", () => {
    expect(judge({}, { to: ["Ada <ada@example.com>"] })).toEqual({
      go: false,
      hold: "personal",
    })
  })

  it("takes name+tag for the same person on the ask list, and for a stranger on the allow list", () => {
    const rules = { allow: ["example.com"], ask: ["boss@example.com"] }
    expect(judge(rules, { to: ["Boss+x@example.com"] })).toEqual({
      go: false,
      hold: "listed_ask",
    })
    expect(
      judge({ allow: ["ada@example.com"] }, { to: ["ada+x@example.com"] })
    ).toEqual({ go: false, hold: "first_domain" })
  })

  it.each([
    "example.net/login",
    "Log in at Example.NET now",
    "ftp://example.net",
    "mailto:eve@example.net",
  ])("reads %j as a link", (body) => {
    expect(judge({ allow: ["example.com"] }, { body })).toEqual({
      go: false,
      hold: "link",
    })
  })

  it("judges a long hostile body in well under a second", () => {
    const started = performance.now()
    for (const part of ["1.1", "1 ", "a.", "GB82", "code ", "a-", "$"])
      judge(
        { allow: ["example.com"] },
        { body: part.repeat(Math.floor(20_000 / part.length)) }
      )
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("lets a listed address go, a personal one too", () => {
    expect(
      judge({ allow: ["eve@gmail.com"] }, { to: ["Eve@gmail.com"] })
    ).toEqual({ go: true, rule: "listed" })
  })

  it("matches a listed domain exactly, never a subdomain, a parent or a look-alike", () => {
    const rules = { allow: ["example.com"] }
    expect(judge(rules)).toEqual({ go: true, rule: "listed" })
    for (const [domain, hold] of [
      ["mail.example.com", "first_domain"],
      ["example.com.evil.net", "first_domain"],
      ["notexample.com", "first_domain"],
      ["examp1e.com", "lookalike"],
      ["example.co", "lookalike"],
    ] as const)
      expect(judge(rules, { to: [`ada@${domain}`] })).toEqual({
        go: false,
        hold,
      })
  })

  it("lets the ask list win, over a subdomain and over the allow list", () => {
    const rules = { ask: ["example.com"], allow: ["ada@example.com"] }
    expect(judge(rules)).toEqual({ go: false, hold: "listed_ask" })
    expect(judge(rules, { to: ["ada@mail.example.com"] })).toEqual({
      go: false,
      hold: "listed_ask",
    })
  })

  it.each([
    ["gmai1.com", "lookalike"],
    ["gmial.com", "lookalike"],
    ["gmaill.com", "lookalike"],
    ["outlook-mail.com", "personal"],
  ])("never takes %s for a business", (domain, hold) => {
    expect(judge({}, { to: [`ada@${domain}`] })).toEqual({ go: false, hold })
  })

  it("holds a domain that looks like a listed one", () => {
    expect(
      judge({ allow: ["greenline.com"] }, { to: ["ada@green1ine.com"] })
    ).toEqual({ go: false, hold: "lookalike" })
  })

  it.each([
    ["money", { body: "The invoice is attached" }, "sensitive_text"],
    ["money in the subject", { subject: "Invoice 12" }, "sensitive_text"],
    ["a link", { body: "See https://example.com/x" }, "link"],
    [
      "money in wide letters",
      { body: "\uff29\uff4e\uff56\uff4f\uff49\uff43\uff45" },
      "sensitive_text",
    ],
    ["a password", { body: "The password is hunter2" }, "secret"],
    ["a password by a short name", { body: "pwd VelvetHarbor9" }, "secret"],
    ["a PIN", { body: "The alarm pin is 4471" }, "secret"],
    ["a spaced code", { body: "Door code: 77 31 90" }, "secret"],
    ["a code its subject names", { subject: "Code", body: "4829" }, "secret"],
    ["a code in the subject", { subject: "Pin 4471" }, "secret"],
    ["a word of a password", { body: "Do you have the password?" }, "secret"],
    ["one in German", { body: "Hast du das WLAN-Passwort?" }, "secret"],
    ["one in Spanish", { body: "\u00BFTienes la contrase\u00F1a?" }, "secret"],
    [
      "one in Japanese",
      { body: "\u6697\u8A3C\u756A\u53F7\u306F\uFF1F" },
      "secret",
    ],
    ["a look-alike letter", { body: "Do you have the c\u043Ede?" }, "secret"],
    ["a card number", { body: "4111 1111 1111 1111" }, "secret"],
  ] as const)("holds %s, even to someone on the list", (_, args, hold) => {
    expect(judge({ allow: ["ada@example.com"] }, args)).toEqual({
      go: false,
      hold,
    })
  })

  it("holds an email to more than five people, and one from a saved draft", () => {
    const allow = ["example.com"]
    const to = Array.from({ length: 6 }, (_, i) => `p${String(i)}@example.com`)
    expect(judge({ allow }, { to })).toEqual({
      go: false,
      hold: "many_recipients",
    })
    expect(judge({ allow }, { to: to.slice(1) })).toEqual({
      go: true,
      rule: "listed",
    })
    expect(judge({ allow }, { draftId: "draft-1" }).go).toBe(false)
  })
})
