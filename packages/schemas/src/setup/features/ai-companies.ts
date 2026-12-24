import { defineFeature } from "../model"

const open = {
  kind: "open",
  label: "Open AI and keys",
  thing: "model",
} as const

const stays = "Those questions go to the AI on this Mac instead."

export const aiCompanies = defineFeature({
  id: "ai-companies",
  title: "AI companies",
  group: "ai",
  tip: "For harder questions you can use a larger model at a company you choose, with your own key. Everything works without one.",
  steps: [
    {
      id: "key",
      version: 1,
      title: "Give eido a key from the company",
      tip: "You make it on the company's own site. eido keeps it in its keychain and never shows it again.",
      action: { ...open, label: "Add a key" },
      done: {
        check: "ai-companies.keys",
        codes: ["working", "refused", "no-credit", "not-answering"],
      },
    },
    {
      id: "rules",
      version: 1,
      title: "Choose which questions may go there",
      opens: [
        "The company reads the questions you choose. Your mail, calendar, files, money and texts are not sent.",
        "One exception, if you turn it on: Proton's Lumo can sum up a Proton email with the names and numbers taken out.",
      ],
      action: { ...open, label: "Choose" },
      done: { check: "ai-companies.rules", codes: ["signed"] },
    },
  ],
  checks: [
    {
      id: "ai-companies.keys",
      codes: {
        working: { level: "ok", says: "Your AI company keys work." },
        none: { level: "off", says: "No AI company is used." },
        missing: {
          level: "warn",
          says: "You chose {detail} for some questions, but eido has no key for it.",
          means: stays,
          fix: { ...open, label: "Add a key" },
        },
        refused: {
          level: "warn",
          says: "{detail} does not accept the key eido has.",
          means: `The key is wrong or was removed there. ${stays}`,
          fix: { ...open, label: "Enter a new key" },
        },
        "no-credit": {
          level: "warn",
          says: "{detail} says your account there has no credit left.",
          means: `Add some on the company's site. ${stays}`,
          fix: open,
        },
        "not-answering": {
          level: "note",
          says: "{detail} did not answer the last time.",
          means: stays,
        },
      },
    },
    {
      id: "ai-companies.rules",
      after: ["vault.checkpoint"],
      codes: {
        signed: {
          level: "ok",
          says: "Only the questions you chose leave this Mac.",
        },
        off: { level: "off", says: "No question leaves this Mac." },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm which questions you allowed to leave this Mac.",
          means: "Until you sign the list again, none does.",
          fix: open,
        },
      },
    },
  ],
})
