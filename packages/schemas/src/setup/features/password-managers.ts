import { defineFeature } from "../model"
import { guide } from "./shared"

const openCard = (label: string) =>
  ({ kind: "open", label, thing: "pass" }) as const

const GUIDE = "docs/password-managers.md"

// 1Password, Bitwarden or Proton Pass, one at a time: the gate reads one manager.
export const passwordManagers = defineFeature({
  id: "password-managers",
  title: "AI keys from your password manager",
  group: "ai",
  tip: "eido can read the keys for outside AI companies from 1Password, Bitwarden or Proton Pass each time it needs one, so it keeps no copy. It never reads a website login.",
  steps: [
    {
      id: "vault",
      version: 1,
      title: "Make a vault for your AI keys",
      how: "Keep only AI keys in it. eido can read everything there.",
      tip: "1Password calls its access a service account, Bitwarden uses a project in Secrets Manager, and Proton Pass needs a paid plan.",
      optional: true,
      action: guide("See how in each manager", GUIDE),
      done: { check: "password-managers.token", codes: ["set", "expiring"] },
      ticks: true,
    },
    {
      id: "command",
      version: 1,
      title: "Install your manager's command",
      tip: "Each manager makes its own command for reading a vault. eido runs a locked copy, so nothing can swap it later.",
      optional: true,
      only: { platform: "darwin" },
      action: guide("See the commands to copy", GUIDE),
      done: { check: "password-managers.command", codes: ["ready"] },
    },
    {
      id: "token",
      version: 1,
      title: "Give eido an access token",
      tip: "Give the token an expiry date if your manager lets you. eido tells you before it runs out.",
      opens: [
        "eido can read everything in the vault or project the token covers, and can't change any of it.",
        "Claude and other agents can't see the token or the keys.",
      ],
      optional: true,
      action: openCard("Choose your manager"),
      done: { check: "password-managers.token", codes: ["set", "expiring"] },
    },
    {
      id: "keys",
      version: 1,
      title: "Pick a key for each AI company",
      tip: "eido lists the names of the items it can see. An AI company with no item keeps using the key you typed in, if there is one.",
      optional: true,
      action: openCard("Pick your keys"),
      done: {
        check: "password-managers.keys",
        codes: ["picked", "readable"],
      },
    },
  ],
  checks: [
    {
      id: "password-managers.command",
      codes: {
        ready: { level: "ok", says: "Your manager's command is ready." },
        off: { level: "off", says: "No manager's command is set up." },
        missing: {
          level: "warn",
          says: "The command for the manager you chose is not set up on this Mac.",
          means:
            "eido can't read your AI keys, so those requests run on your Mac's own model.",
          fix: guide("See the commands to copy", GUIDE),
        },
        refused: {
          level: "warn",
          says: "eido won't run your manager's command, because the file changed or someone else could change it.",
          means:
            "This is normal after you update the command. Until you copy it again, those requests run on your Mac's own model.",
          fix: guide("See the commands to copy", GUIDE),
        },
      },
    },
    {
      id: "password-managers.token",
      codes: {
        set: {
          level: "ok",
          says: "eido has an access token for your manager.",
        },
        off: { level: "off", says: "eido is not using a password manager." },
        expiring: {
          level: "warn",
          says: "Your manager's access token ends on {detail}.",
          means: "After that, eido can't read your AI keys.",
          fix: openCard("Paste a new token"),
        },
        expired: {
          level: "warn",
          says: "Your manager's access token ended on {detail}.",
          means:
            "eido can't read your AI keys, so those requests run on your Mac's own model.",
          fix: openCard("Paste a new token"),
        },
        missing: {
          level: "warn",
          says: "You picked keys in your manager, but eido has no access token for it.",
          means:
            "eido can't read your AI keys, so those requests run on your Mac's own model.",
          fix: openCard("Paste a token"),
        },
        "not-verified": {
          level: "warn",
          says: "eido can't confirm that you approved the password manager settings.",
          means: "eido uses no outside AI key until you approve them again.",
          fix: openCard("Approve them again"),
        },
      },
    },
    {
      id: "password-managers.keys",
      after: ["password-managers.command", "password-managers.token"],
      codes: {
        readable: {
          level: "ok",
          says: "eido can read the AI keys you picked.",
        },
        picked: {
          level: "ok",
          says: "You picked AI keys, and eido has not needed one since it started.",
        },
        off: { level: "off", says: "No AI key comes from a password manager." },
        "none-picked": {
          level: "note",
          says: "eido can reach your manager, but you have not picked a key yet.",
        },
        "sign-in-refused": {
          level: "warn",
          says: "Your manager refused eido's access token.",
          means:
            "The token may have been removed or run out. Those requests run on your Mac's own model.",
          fix: openCard("Paste a new token"),
        },
        "not-readable": {
          level: "warn",
          says: "eido could not read the key for {detail}.",
          means:
            "The item may have moved or been renamed, or it holds something other than a key. Those requests run on your Mac's own model.",
          fix: openCard("Pick it again"),
        },
        "not-answering": {
          level: "warn",
          says: "Your manager did not answer in time.",
          means: "Those requests run on your Mac's own model until it does.",
          fix: openCard("Test it again"),
        },
      },
    },
  ],
})
