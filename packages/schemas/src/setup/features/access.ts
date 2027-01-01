import { defineFeature } from "../model"

const review = {
  kind: "open",
  label: "Look at the list",
  thing: "access",
  params: { review: "1" },
} as const

// The rules of who gets what (ADR 0023). It comes first: for someone who used eido before there
// were rules, or before the newest defaults, this is what an update asks of them.
export const access = defineFeature({
  id: "access",
  title: "Who gets what",
  group: "safety",
  needed: true,
  tip: "One set of rules says what Claude can see of your mail, calendar, to-dos and the rest, and what may change without asking you.",
  steps: [
    {
      id: "defaults",
      version: 1,
      title: "Choose who gets what",
      tip: "eido shows one list of what it suggests to open. Leave out what you don't want; that stays as it is today.",
      opens: [
        "What you open goes to Claude when it asks, and so to Anthropic, the company that runs it.",
      ],
      action: review,
      done: { check: "access.defaults", codes: ["signed", "nobody"] },
    },
  ],
  checks: [
    {
      id: "access.defaults",
      after: ["vault.checkpoint"],
      codes: {
        signed: { level: "ok", says: "Your rules say who gets what." },
        nobody: {
          level: "off",
          says: "Nobody outside this Mac is connected to eido.",
        },
        waiting: {
          level: "note",
          says: "eido has suggestions for who gets what that you have not looked at.",
          means: "Nothing more opens until you choose.",
          fix: review,
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm your rules for who gets what.",
          means:
            "Until you sign them again, Claude gets nothing and eido asks you before every change.",
          fix: { kind: "open", label: "Sign them again", thing: "access" },
        },
      },
    },
  ],
})
