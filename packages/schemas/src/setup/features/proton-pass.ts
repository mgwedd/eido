import { defineFeature } from "../model"
import { guide } from "./shared"

const open = { kind: "open", label: "Open Proton Pass", thing: "pass" } as const

const lost =
  "The keys kept there cannot be used. The AI on this Mac answers instead."

const install = guide("How to install it", "docs/proton-pass.md")

export const protonPass = defineFeature({
  id: "proton-pass",
  title: "Proton Pass",
  group: "ai",
  tip: "Keep the keys of AI companies in Proton Pass and let eido read one only at the moment it needs it.",
  steps: [
    {
      id: "vault",
      version: 1,
      title: "Make a vault for eido in Proton Pass",
      tip: "Put only the AI companies' keys in it. Then make an access token that can view that one vault. It needs a paid Proton Pass plan.",
      opens: ["Whoever has the token can read everything in that vault."],
      action: {
        kind: "link",
        label: "Open Proton Pass",
        url: "https://pass.proton.me",
      },
      done: { check: "proton-pass.token", codes: ["set", "ends-soon"] },
      ticks: true,
    },
    {
      id: "command",
      version: 1,
      title: "Install Proton's command on this Mac",
      tip: "The guide puts it where no other program can swap it, because it handles your keys.",
      action: install,
      done: { check: "proton-pass.command", codes: ["ready"] },
    },
    {
      id: "token",
      version: 1,
      title: "Give eido the access token",
      opens: [
        "eido can read what is in that vault, and nothing else in Proton Pass.",
      ],
      action: open,
      done: { check: "proton-pass.token", codes: ["set", "ends-soon"] },
    },
    {
      id: "keys",
      version: 1,
      title: "Choose the key for each company",
      tip: "The card has a test that says whether each key can be read.",
      action: open,
      done: {
        check: "proton-pass.keys",
        codes: ["readable", "not-readable", "not-answering"],
      },
    },
  ],
  checks: [
    {
      id: "proton-pass.command",
      codes: {
        ready: { level: "ok", says: "Proton's command is installed." },
        missing: { level: "off", says: "Proton's command is not installed." },
        changed: {
          level: "warn",
          says: "Proton's command changed since you installed it for eido.",
          means: `eido does not run it. ${lost}`,
          fix: install,
        },
      },
    },
    {
      id: "proton-pass.token",
      after: ["vault.checkpoint"],
      codes: {
        set: { level: "ok", says: "eido has an access token." },
        none: { level: "off", says: "No access token is set." },
        missing: {
          level: "warn",
          says: "eido no longer has its access token for Proton Pass.",
          means: lost,
          fix: { ...open, label: "Enter a new token" },
        },
        "ends-soon": {
          level: "warn",
          says: "The Proton Pass access token ends on {detail}.",
          means: "Make a new one before then and enter it here.",
          fix: { ...open, label: "Enter a new token" },
        },
        ended: {
          level: "warn",
          says: "The Proton Pass access token has ended.",
          means: lost,
          fix: { ...open, label: "Enter a new token" },
        },
        refused: {
          level: "warn",
          says: "Proton Pass does not accept eido's access token.",
          means: lost,
          fix: { ...open, label: "Enter a new token" },
        },
      },
    },
    {
      id: "proton-pass.keys",
      after: ["vault.checkpoint"],
      codes: {
        readable: { level: "ok", says: "eido can read the keys you chose." },
        none: { level: "off", says: "No key is read from Proton Pass." },
        "not-readable": {
          level: "warn",
          says: "eido cannot read the key for {detail} in Proton Pass.",
          means: `It may have been moved, renamed or emptied. ${lost}`,
          fix: open,
        },
        "not-answering": {
          level: "note",
          says: "Proton Pass did not answer the last time.",
          means: "eido tries again when it next needs a key.",
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm which keys you chose in Proton Pass.",
          means: lost,
          fix: open,
        },
      },
    },
  ],
})
