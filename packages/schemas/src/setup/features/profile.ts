import { defineFeature } from "../model"

const aboutYou = {
  kind: "open",
  label: "Open About you",
  thing: "you",
} as const

export const profile = defineFeature({
  id: "profile",
  title: "Who you are",
  group: "start",
  needed: true,
  tip: "eido files everything it reads under a person or a company, so your own accounts and those of a business stay apart.",
  steps: [
    {
      id: "who",
      version: 1,
      title: "Tell eido who you are",
      tip: "Add yourself, and any company you look after.",
      action: aboutYou,
      done: { check: "profile.person", codes: ["set"] },
    },
  ],
  checks: [
    {
      id: "profile.person",
      codes: {
        set: { level: "ok", says: "eido knows who it works for." },
        unnamed: {
          level: "note",
          says: "eido does not know your name yet.",
          means: "It drafts replies for you without knowing who they are from.",
          fix: aboutYou,
        },
        missing: {
          level: "warn",
          says: "eido does not know who it works for yet.",
          means:
            "It has nowhere to file events, to-dos and documents, so it keeps none.",
          fix: aboutYou,
        },
      },
    },
  ],
})
