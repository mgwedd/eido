import { defineFeature } from "../model"
import { connection, openConnection, sync } from "./shared"

const lost = "eido does not see your texts."
const connect = openConnection("Open Messages in eido", "messages")

const installReader = {
  kind: "terminal",
  label: "Install the reader",
  command: "pnpm install:messages-reader",
} as const

const fullDiskAccess = {
  kind: "mac",
  label: "Open Full Disk Access",
  pane: "full-disk-access",
  where: "eido-messages-reader",
} as const

const openCard = <const Label extends string>(
  label: Label,
  params: Readonly<Record<string, string>> = {}
) => ({ kind: "open", label, thing: "messages", params }) as const

const choose = openCard("Choose people")
// The card asks the Mac itself, once the person presses there; opening it asks for nothing.
const askForNames = openCard("Show names", { ask: "contacts" })
const checkSending = openCard("Check sending", { check: "sending" })

export const messages = defineFeature({
  id: "messages",
  title: "Messages",
  group: "texts",
  tip: "eido reads only the people you choose, shows who waits for you and drafts replies. Your texts stay on this Mac unless your own rules open them.",
  steps: [
    {
      id: "reader",
      version: 2,
      changed:
        "The new reader shows names and leaves out more sign-in codes. Install it once more.",
      title: "Install the Messages reader",
      tip: "It is part of eido and is built on this Mac. The command opens the next setting and waits for you.",
      only: { platform: "darwin" },
      action: installReader,
      done: {
        check: "messages.reader",
        codes: ["ready", "no-access", "not-running", "older", "new-layout"],
      },
    },
    {
      id: "access",
      version: 2,
      changed:
        "macOS gives this to one version of the reader only. Give it to the new one.",
      title: "Give the reader Full Disk Access",
      tip: "macOS keeps your texts behind this setting. Only the reader gets it, not the rest of eido.",
      only: { platform: "darwin" },
      opens: [
        "macOS lets the reader open every file on this Mac. It opens only your Messages history.",
      ],
      action: fullDiskAccess,
      done: {
        check: "messages.reader",
        codes: ["ready", "not-running", "new-layout"],
      },
    },
    {
      id: "names",
      version: 1,
      title: "Show names beside the numbers",
      tip: "The Mac asks once, on its own screen.",
      only: { platform: "darwin" },
      opens: ["The reader can see the names and numbers in Contacts."],
      optional: true,
      action: askForNames,
      done: { check: "messages.names", codes: ["on"] },
    },
    {
      id: "conversations",
      version: 1,
      title: "Choose whose texts eido reads",
      tip: "Pick people one by one, or everyone you have written to.",
      only: { platform: "darwin" },
      opens: [
        "eido can read everything in the conversations you choose, older texts too.",
        "It can send a text there only when you approve that text.",
      ],
      action: choose,
      done: { check: "messages.conversations", codes: ["some", "everyone"] },
    },
    {
      id: "sending",
      version: 1,
      title: "Check that eido can send a text",
      tip: "Nothing is sent. The Mac asks on its own screen, so do this while you are there.",
      only: { platform: "darwin", plane: "single" },
      opens: ["eido can have Messages send a text that you approved."],
      action: checkSending,
      done: { check: "messages.sending", codes: ["ready"] },
    },
  ],
  checks: [
    {
      id: "messages.reader",
      codes: {
        ready: { level: "ok", says: "The Messages reader is ready." },
        missing: {
          level: "off",
          says: "The Messages reader is not installed.",
        },
        "not-running": {
          level: "warn",
          says: "The Messages reader is not running.",
          means: `${lost} It should start when you log in on the Mac.`,
          fix: installReader,
        },
        "no-access": {
          level: "warn",
          says: "The Messages reader has no Full Disk Access.",
          means: `${lost} macOS takes it away when the reader changes.`,
          fix: fullDiskAccess,
        },
        older: {
          level: "warn",
          says: "The Messages reader is older than this eido.",
          means:
            "Names and some texts may be missing. After installing it, give it Full Disk Access again.",
          fix: { ...installReader, label: "Update the reader" },
        },
        "new-layout": {
          level: "warn",
          says: "macOS changed how it keeps texts, and this eido does not know the new way.",
          means: `${lost} An update of eido brings it back.`,
          fix: { kind: "open", label: "Look for an update", thing: "update" },
        },
      },
    },
    {
      id: "messages.conversations",
      after: ["vault.checkpoint"],
      codes: {
        some: {
          level: "ok",
          says: "eido reads {detail} of your conversations.",
        },
        everyone: {
          level: "ok",
          says: "eido reads the conversations of everyone you have written to.",
        },
        off: { level: "off", says: "No conversation is read." },
        none: {
          level: "warn",
          says: "The Messages reader works, but you have not chosen anyone.",
          means: "It looks connected, and eido reads no text.",
          fix: choose,
          unfinished: true,
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm whose texts you chose.",
          means: "It reads none until you choose again.",
          fix: choose,
        },
      },
    },
    {
      id: "messages.names",
      codes: {
        on: { level: "ok", says: "Names from Contacts are shown." },
        "not-asked": {
          level: "off",
          says: "eido shows numbers and not names.",
        },
        denied: {
          level: "note",
          says: "Contacts is off for the Messages reader.",
          means: "eido shows numbers instead of names.",
          fix: {
            kind: "mac",
            label: "Open Contacts access",
            pane: "contacts",
            where: "eido-messages-reader",
          },
        },
      },
    },
    {
      id: "messages.sending",
      codes: {
        ready: { level: "ok", says: "eido can send the texts you approve." },
        "not-checked": {
          level: "off",
          says: "Nobody has checked yet that eido can send a text.",
        },
        "not-allowed": {
          level: "warn",
          says: "macOS does not let eido use Messages.",
          means: "eido can read your texts and cannot send any.",
          fix: {
            kind: "mac",
            label: "Open Automation",
            pane: "automation",
            where: "Messages, under node",
          },
        },
        "no-account": {
          level: "warn",
          says: "Messages on the Mac is not signed in.",
          means:
            "eido cannot send any text. Sign in there under Settings, iMessage.",
          fix: { ...checkSending, label: "Check again" },
        },
        failed: {
          level: "warn",
          says: "The last check of sending did not finish.",
          means: "A question may be waiting on the Mac's screen.",
          fix: { ...checkSending, label: "Check again" },
        },
      },
    },
    connection({
      id: "messages",
      name: "Messages",
      lost,
      again: connect,
      after: ["messages.reader"],
      refused: {
        level: "warn",
        says: "macOS does not let eido read your texts.",
        means: `${lost} The reader needs Full Disk Access.`,
        fix: fullDiskAccess,
      },
      notAnswering: {
        level: "warn",
        says: "The Messages reader does not answer.",
        means: lost,
        fix: installReader,
      },
    }),
    sync({ id: "messages", name: "Messages", what: "texts" }),
  ],
})
