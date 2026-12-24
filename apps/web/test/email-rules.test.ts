import { describe, expect, test } from "vitest"
import {
  accessRefusal,
  emailRulesDraft,
  emailRulesFromDraft,
  emailRulesProblem,
} from "../lib/email-rules"
import {
  signedEmailRules,
  suggestedEmailRules,
} from "./fixtures/assistant-access"

const typed = emailRulesDraft(suggestedEmailRules)

describe("emailRulesFromDraft", () => {
  test("signs entries once, trimmed and in lower case, without blank lines", () => {
    const rules = emailRulesFromDraft({
      ...typed,
      allow:
        " Billing@Example.invalid \n\nbilling@example.invalid\nacme.example.invalid, ops.example.invalid",
      ask: "\n  \n",
    })
    expect(rules.allow).toEqual([
      "billing@example.invalid",
      "acme.example.invalid",
      "ops.example.invalid",
    ])
    expect(rules.ask).toEqual([])
  })

  test("gives signed rules back as they were", () => {
    expect(emailRulesFromDraft(emailRulesDraft(signedEmailRules))).toEqual({
      business: "ask",
      holdSensitive: false,
      perDay: 5,
      allow: ["billing@example.invalid"],
      ask: ["rival.example.invalid"],
    })
  })
})

describe("emailRulesProblem", () => {
  const problem = (edit: Partial<typeof typed>) =>
    emailRulesProblem(emailRulesFromDraft({ ...typed, ...edit }))

  test.each(["0", "50", " 7 "])("takes %j emails a day", (perDay) => {
    expect(problem({ perDay })).toBeUndefined()
  })

  test.each(["", "51", "-1", "2.5", "1e1"])(
    "refuses %j emails a day",
    (perDay) => {
      expect(problem({ perDay })).toBe(
        "Most emails a day needs a whole number from 0 to 50."
      )
    }
  )

  test.each([
    "jane",
    "jane doe",
    "@example.invalid",
    "jane@localhost",
    "Jane <jane@example.invalid>",
    `${"a".repeat(250)}.example.invalid`,
  ])("names %j as no address or domain", (entry) => {
    expect(problem({ allow: `ok.example.invalid\n${entry}` })).toBe(
      `Always OK: "${entry.toLowerCase()}" is not an email address or a domain.`
    )
  })

  test("takes a hundred entries and no more", () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, n) => `a${n}.example.invalid`).join(
        "\n"
      )
    expect(problem({ ask: lines(100) })).toBeUndefined()
    expect(problem({ ask: lines(101) })).toBe(
      "Always ask takes at most 100 entries."
    )
  })
})

test("a gate refusal names the lists as the page does", () => {
  expect(
    accessRefusal("invalid assistant access: ask lists an entry twice")
  ).toBe("Always ask lists an entry twice.")
  expect(accessRefusal("a tool is listed twice.")).toBe(
    "A tool is listed twice."
  )
})
