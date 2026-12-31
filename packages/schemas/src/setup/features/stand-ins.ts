import { defineFeature } from "../model"
import { keepOpen } from "./vault"

const lost =
  "Where your rules hide people, Claude reads [hidden] for them, and a name it was given before is refused."
const look = {
  kind: "open",
  label: "Open Hidden names",
  thing: "names",
} as const

// Hidden people need no setup: they get their stand-ins once a rule of the owner's hides them.
// What can go wrong is the gate's sealed list of who is who, and no answer here says anyone in it.
export const standIns = defineFeature({
  id: "stand-ins",
  title: "Hidden names",
  group: "safety",
  tip: "Where your rules hide people, Claude gets the same made-up label for each of them, and only eido knows who it stands for.",
  steps: [],
  checks: [
    {
      id: "stand-ins.list",
      after: ["vault.keychain", "vault.checkpoint"],
      codes: {
        ready: { level: "ok", says: "Hidden people can be told apart." },
        off: {
          level: "off",
          says: "This eido hides people without telling them apart.",
        },
        locked: {
          level: "warn",
          says: "eido's keychain is locked, so it cannot open its list of hidden names.",
          means: lost,
          fix: keepOpen,
        },
        "no-key": {
          level: "warn",
          says: "The key to your list of hidden names is no longer in eido's keychain.",
          means: `${lost} Starting over makes a new list.`,
          fix: { ...look, label: "Start over" },
        },
        "not-readable": {
          level: "warn",
          says: "eido can't open its list of hidden names.",
          means: `${lost} A newer eido may have written the file.`,
          fix: { kind: "open", label: "Look for an update", thing: "update" },
        },
      },
    },
  ],
})
