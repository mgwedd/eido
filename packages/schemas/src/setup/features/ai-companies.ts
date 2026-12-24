import { defineFeature } from "../model"

const open = {
  kind: "open",
  label: "Open AI and keys",
  thing: "model",
} as const

const rules = {
  kind: "open",
  label: "Choose what it may read",
  thing: "access",
} as const

const pick = { ...open, label: "Pick its model" } as const

const stays = "The AI on this Mac answers those questions instead."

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
      id: "model",
      version: 1,
      title: "Pick which of its models to ask",
      tip: "eido reads the list from the company with your key. A larger model answers better and costs more.",
      action: pick,
      done: { check: "ai-companies.model", codes: ["picked", "gone"] },
    },
    {
      id: "rules",
      version: 2,
      changed:
        "Your list of questions for AI companies has ended. Your rules now say what each may read, and nothing goes there until one opens something.",
      title: "Choose what the company may read",
      opens: [
        "The company reads what you open to it, and only to answer a question you ask.",
        "Details you hide are replaced before anything is sent. Passwords and sign-in codes always are.",
      ],
      action: rules,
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
          says: "Your rules let {detail} read something, but eido has no key for it.",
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
      id: "ai-companies.model",
      after: ["ai-companies.keys"],
      codes: {
        picked: {
          level: "ok",
          says: "eido knows which model to ask at each AI company.",
        },
        none: { level: "off", says: "There is no AI company to ask." },
        "not-picked": {
          level: "off",
          says: "No model is picked yet, and no rule needs one.",
        },
        missing: {
          level: "warn",
          says: "eido may ask {detail}, but does not know which of its models.",
          means: stays,
          fix: pick,
        },
        gone: {
          level: "warn",
          says: "{detail} does not offer the model you picked, or not any more.",
          means: stays,
          fix: { ...open, label: "Pick another" },
        },
      },
    },
    {
      id: "ai-companies.rules",
      after: ["vault.checkpoint"],
      codes: {
        signed: {
          level: "ok",
          says: "Your rules say what an AI company may read.",
        },
        off: { level: "off", says: "No AI company may read anything." },
        ended: {
          level: "note",
          says: "Your list of questions for {detail} ended with an update.",
          means: "Nothing goes there now, until a rule of yours opens it.",
          fix: { ...open, label: "See what ended" },
        },
      },
    },
    {
      // A program of the owner's own that shortens what is sent (ADR 0012). eido goes on without it.
      id: "ai-companies.headroom",
      codes: {
        off: { level: "off", says: "Nothing shortens what AI companies get." },
        on: {
          level: "ok",
          says: "Headroom shortens what AI companies get.",
        },
        "not-answering": {
          level: "note",
          says: "Headroom, which shortens what AI companies get, did not answer.",
          means:
            "The last question went straight to the company. Start Headroom on the Mac to use it again.",
        },
      },
    },
  ],
})
