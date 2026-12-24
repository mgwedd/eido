import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "eido does not see your calendar or reminders."
const connect = openConnection("Connect", "apple-eventkit")

const installHelper = {
  kind: "terminal",
  label: "Install the helper",
  command: "pnpm install:eventkit-helper",
} as const

const allow = {
  kind: "terminal",
  label: "Ask macOS for access",
  command: "pnpm install:eventkit-helper --authorize",
} as const

const readAll = {
  kind: "setting",
  label: "Read all my calendars",
  settings: [{ key: "EIDO_APPLE_CALENDARS", value: "*" }],
} as const

export const apple = defineFeature({
  id: "apple",
  title: "Apple Calendar and Reminders",
  group: "calendar",
  tip: "A small helper on the Mac reads them, so every calendar you have in Apple's Calendar app works, whoever runs it.",
  steps: [
    {
      id: "helper",
      version: 1,
      title: "Install the calendar helper",
      tip: "It is part of eido and is built on this Mac. At the end it prints two lines. Put them in eido's settings file, as it says, and restart eido.",
      only: { platform: "darwin" },
      action: installHelper,
      done: { check: "apple.helper", codes: ["ready", "not-running"] },
    },
    {
      id: "allow",
      version: 1,
      title: "Let the helper see Calendar and Reminders",
      tip: "macOS asks twice, once for each. The helper is called eido-helper there.",
      only: { platform: "darwin" },
      opens: ["eido can see all your calendars and reminders on this Mac."],
      action: allow,
      done: { check: "apple.connection", codes: CONNECTED },
    },
    {
      id: "connect",
      version: 1,
      title: "Connect Calendar and Reminders",
      opens: [
        "eido can add and change events and reminders, when you approve it.",
      ],
      only: { platform: "darwin" },
      action: connect,
      done: { check: "apple.connection", codes: CONNECTED },
    },
    {
      id: "calendars",
      version: 1,
      title: "Choose what eido reads",
      tip: "This reads every calendar in Apple's Calendar app, from two weeks back to six months ahead.",
      only: { platform: "darwin" },
      opens: ["eido's answers and brief can use every event it finds."],
      action: readAll,
      done: { check: "apple.calendars", codes: ["chosen"] },
    },
  ],
  checks: [
    {
      id: "apple.helper",
      codes: {
        ready: { level: "ok", says: "The calendar helper is running." },
        missing: {
          level: "off",
          says: "The calendar helper is not installed.",
        },
        "not-running": {
          level: "warn",
          says: "The calendar helper is not running.",
          means: lost,
          fix: installHelper,
        },
        older: {
          level: "warn",
          says: "The calendar helper is older than this eido.",
          means: `${lost} After installing it, macOS asks for access once more.`,
          fix: { ...installHelper, label: "Update the helper" },
        },
      },
    },
    connection({
      id: "apple",
      name: "Apple Calendar and Reminders",
      lost,
      again: connect,
      after: ["apple.helper"],
      refused: {
        level: "warn",
        says: "macOS does not let eido see Calendar and Reminders.",
        means: `${lost} Once macOS allows it, press Connect on the card.`,
        fix: allow,
      },
    }),
    {
      id: "apple.calendars",
      codes: {
        chosen: { level: "ok", says: "eido reads your calendars." },
        off: { level: "off", says: "No calendar is read." },
        "none-chosen": {
          level: "warn",
          says: "eido is allowed to read your calendars, but was never told to.",
          means: "It looks connected, and no event comes in.",
          fix: readAll,
        },
      },
    },
    sync({
      id: "apple",
      name: "Apple Calendar and Reminders",
      what: "events",
    }),
  ],
})
