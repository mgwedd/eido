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

const choose = {
  kind: "open",
  label: "Choose conversations",
  thing: "messages",
} as const

export const messages = defineFeature({
  id: "messages",
  title: "Messages",
  group: "texts",
  tip: "eido reads only the conversations you pick. Texts are never sent to an AI company.",
  steps: [
    {
      id: "reader",
      version: 1,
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
      version: 1,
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
      id: "conversations",
      version: 1,
      title: "Choose the conversations eido may read",
      only: { platform: "darwin" },
      opens: [
        "eido can read everything in the conversations you pick, older texts too.",
        "It can send a text there only when you approve that text.",
      ],
      action: choose,
      done: { check: "messages.conversations", codes: ["some"] },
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
          means: `${lost} After installing it, give it Full Disk Access again.`,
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
        off: { level: "off", says: "No conversation is read." },
        none: {
          level: "warn",
          says: "The Messages reader works, but you have not picked a conversation.",
          means: "It looks connected, and eido reads no text.",
          fix: choose,
          unfinished: true,
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm which conversations you picked.",
          means: "It reads none until you pick them again.",
          fix: choose,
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
