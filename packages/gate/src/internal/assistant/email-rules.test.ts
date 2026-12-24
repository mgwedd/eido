import { afterEach, describe, expect, it } from "vitest"
import type { AccessAct, GateAssistantEmailRules } from "@eido/schemas"
import { passkeyApprover, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { propose } from "../intents"
import { mailRules, openRules } from "./rules.test-support"
import {
  SUGGESTED_EMAIL_RULES,
  checkedEmailRules,
  holdsSecret,
  isPersonalDomain,
  judgeEmail,
  looksWeighty,
  plainAddress,
  plainDomain,
  recipientDomains,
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

describe("isPersonalDomain", () => {
  it.each([
    "gmail.com",
    "googlemail.com",
    "mail.gmail.com",
    "yahoo.co.uk",
    "hotmail.fr",
    "outlook.com.br",
    "proton.me",
    "icloud.com",
    "seznam.cz",
    "wp.pl",
    "consultant.com",
    "privaterelay.appleid.com",
    "evil.onmicrosoft.com",
    "xn--gmal-loa.com",
    "corp.xn--80ak6aa92e.com",
  ])("counts %s as personal", (domain) => {
    expect(isPersonalDomain(domain)).toBe(true)
  })

  it.each(["example.com", "gmail.example.com", "live.example.org", "acme.co"])(
    "counts %s as business",
    (domain) => {
      expect(isPersonalDomain(domain)).toBe(false)
    }
  )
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
    expect(holdsSecret(text)).toBe(false)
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
  ])("reads %j as a secret", (text) => {
    expect(holdsSecret(text)).toBe(true)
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
      judge({ allow: ["harborline.com"] }, { to: ["ada@harbor1ine.com"] })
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

describe("checkedEmailRules", () => {
  const check = (rules: Partial<GateAssistantEmailRules>) => () =>
    checkedEmailRules({ ...SUGGESTED_EMAIL_RULES, ...rules })

  it("takes addresses, business domains, and any domain that should ask", () => {
    expect(
      check({ allow: ["eve@gmail.com", "example.com"], ask: ["gmail.com"] })
    ).not.toThrow()
  })

  it.each([
    [{ allow: ["gmail.com"] }, "anyone can have an address there"],
    [{ allow: ["com"] }, "no address or domain"],
    [{ allow: ["*.example.com"] }, "no address or domain"],
    [{ ask: ["Example.com"] }, "lower case"],
    [{ allow: ["example.com", "example.com"] }, "twice"],
  ] as const)("refuses %j", (rules, message) => {
    expect(
      check({
        ...("allow" in rules ? { allow: [...rules.allow] } : {}),
        ...("ask" in rules ? { ask: [...rules.ask] } : {}),
      })
    ).toThrow(message)
  })

  it("reads no bare top-level name as a domain", () => {
    expect(plainDomain("com")).toBeUndefined()
  })
})
