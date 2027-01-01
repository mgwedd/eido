import { defineFeature } from "../model"
import { guide } from "./shared"

const access = {
  kind: "open",
  label: "Choose what Claude can do",
  thing: "access",
} as const

const newLink = {
  kind: "terminal",
  label: "Make a new link",
  command: "pnpm stack:gate assistant-link",
} as const

const startRelay = {
  kind: "repair",
  label: "Start the connection",
  repair: "start-relay-agent",
} as const

// The relay runs in a VM of its own and is the way in from outside, so no update in the app
// touches it (ADR 0018).
const updateRelay = {
  kind: "terminal",
  label: "Update the relay",
  command: "pnpm relay:update",
} as const

const lost = "Claude cannot see or ask eido anything."

export const claude = defineFeature({
  id: "claude",
  title: "Claude",
  group: "ai",
  tip: "Claude can use eido from your phone or computer. It sees only what you turn on, and each thing it asks for is in your activity.",
  steps: [
    {
      id: "relay",
      version: 1,
      title: "Install the relay on this Mac",
      tip: "The relay is a small program that passes Claude's questions to eido. It comes with eido, and you install it from eido's folder.",
      only: { platform: "darwin" },
      opens: [
        "The relay has an address on the open internet. Nobody gets past it without your passphrase.",
      ],
      action: guide("Open the relay's guide", "packages/relay/docs/setup.md"),
      done: {
        check: "claude.relay",
        codes: ["answering", "not-answering", "not-the-relay"],
      },
    },
    {
      id: "access",
      version: 1,
      title: "Choose what Claude may see and do",
      tip: "Do this before you link the two, so Claude starts with your list and not with eido's suggestion.",
      opens: [
        "What you turn on here goes to Claude when it asks, and so to Anthropic, the company that runs it.",
      ],
      action: access,
      done: { check: "claude.tools", codes: ["chosen", "none"] },
    },
    {
      id: "point",
      version: 1,
      title: "Tell eido to use the relay",
      only: { platform: "darwin" },
      action: {
        kind: "setting",
        label: "Use the relay",
        settings: [
          {
            key: "EIDO_ASSISTANT_RELAY_URL",
            value: "http://127.0.0.1:23917",
          },
        ],
      },
      done: {
        check: "claude.link",
        codes: ["connected", "no-token", "refused", "not-answering"],
      },
    },
    {
      id: "link",
      version: 1,
      title: "Link eido to the relay",
      how: "The command prints a code for the relay. The guide says where the relay takes it.",
      only: { platform: "darwin" },
      action: newLink,
      done: { check: "claude.link", codes: ["connected", "not-answering"] },
    },
    {
      id: "add",
      version: 1,
      title: "Add eido in Claude",
      how: "In Claude's settings, add a connector with the relay's address, then sign in with the passphrase you chose.",
      action: {
        kind: "link",
        label: "Open Claude's connectors",
        url: "https://claude.ai/settings/connectors",
      },
      done: { check: "claude.last-call", codes: ["called"] },
    },
  ],
  checks: [
    {
      id: "claude.relay",
      codes: {
        answering: { level: "ok", says: "The relay is running." },
        off: { level: "off", says: "No relay is set up." },
        "not-answering": {
          level: "warn",
          says: "The relay on this Mac is not answering.",
          means: lost,
          fix: startRelay,
        },
        "not-the-relay": {
          level: "warn",
          says: "Another program answers where the relay should be.",
          means: lost,
          fix: guide(
            "How to check the relay",
            "infra/assistant-relay/README.md"
          ),
        },
      },
    },
    {
      // Whether the relay installed here was built from the bundle this version ships.
      id: "claude.relay-build",
      after: ["claude.relay"],
      codes: {
        current: { level: "ok", says: "The relay matches this eido." },
        off: {
          level: "off",
          says: "There is no relay of eido's to compare.",
        },
        different: {
          level: "note",
          says: "The relay was built from another version than this eido.",
          means:
            "It keeps working. It changes only when you run the command on the Mac, in eido's folder.",
          fix: updateRelay,
        },
      },
    },
    {
      // The state of the gate's own link to the relay, as its agent last saw it.
      id: "claude.link",
      after: ["claude.relay", "vault.checkpoint"],
      codes: {
        connected: { level: "ok", says: "eido and the relay are linked." },
        off: { level: "off", says: "eido is not linked to Claude." },
        "no-token": {
          level: "warn",
          says: "eido has no link to the relay yet.",
          means: lost,
          fix: newLink,
          unfinished: true,
        },
        refused: {
          level: "warn",
          says: "The relay does not accept eido's link.",
          means: `${lost} This happens after the relay is installed again.`,
          fix: newLink,
        },
        unreadable: {
          level: "warn",
          says: "eido cannot open the link it keeps in its keychain.",
          means: lost,
          fix: {
            kind: "terminal",
            label: "Open eido's keychain",
            command: "pnpm stack:keychain",
          },
        },
        "not-answering": {
          level: "warn",
          says: "eido cannot reach the relay on this Mac.",
          means: `${lost} eido keeps trying.`,
          fix: startRelay,
        },
      },
    },
    {
      id: "claude.tools",
      after: ["claude.link", "access.defaults"],
      codes: {
        chosen: {
          level: "ok",
          says: "You chose what Claude can see and do.",
        },
        // `access.defaults` says that the list waits.
        suggested: {
          level: "ok",
          says: "Claude can see and do what your earlier settings allowed.",
        },
        none: {
          level: "note",
          says: "Claude is linked, and your rules give it nothing.",
          fix: access,
        },
      },
    },
    {
      id: "claude.last-call",
      after: ["claude.link"],
      codes: {
        called: { level: "ok", says: "Claude last asked eido on {detail}." },
        never: {
          level: "note",
          says: "Claude has never asked eido anything.",
          means: "eido may not be added in Claude yet.",
          fix: {
            kind: "link",
            label: "Open Claude's connectors",
            url: "https://claude.ai/settings/connectors",
          },
        },
      },
    },
  ],
})
