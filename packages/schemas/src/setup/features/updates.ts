import { defineFeature } from "../model"
import { guide } from "./shared"

const inTerminal = {
  kind: "terminal",
  label: "Update in Terminal",
  command: "pnpm stack:update",
} as const

const seeUpdate = {
  kind: "open",
  label: "See what happened",
  thing: "update",
} as const

export const updates = defineFeature({
  id: "updates",
  title: "Updates",
  group: "start",
  tip: "Nothing is installed until you approve it with your passkey. If a new version does not start, eido goes back to the one you had.",
  steps: [
    {
      id: "look-daily",
      version: 1,
      title: "Look for updates once a day",
      tip: "The question goes to eido's own page on GitHub. It carries nothing about you or this Mac.",
      opens: [
        "GitHub sees your internet address once a day, as it would for any visitor.",
      ],
      optional: true,
      action: {
        kind: "setting",
        label: "Turn on",
        settings: [{ key: "EIDO_UPDATE_CHECK", value: "1" }],
      },
      done: { check: "updates.daily", codes: ["on"] },
    },
  ],
  checks: [
    {
      id: "updates.version",
      codes: {
        current: { level: "ok", says: "eido is up to date." },
        "not-looked": {
          level: "ok",
          says: "eido has not looked for a newer version yet.",
        },
        available: {
          level: "note",
          says: "A newer eido is ready to install.",
          fix: { kind: "open", label: "See what's new", thing: "update" },
        },
        "not-running": {
          level: "warn",
          says: "A newer eido is on this Mac, but the old one is still running.",
          means: "What is new in it does not work yet.",
          fix: {
            kind: "terminal",
            label: "Start the new version",
            command: "pnpm stack:update",
          },
        },
      },
    },
    {
      id: "updates.last",
      codes: {
        installed: { level: "ok", says: "The last update went in." },
        none: { level: "ok", says: "No update has run yet." },
        "nothing-changed": {
          level: "note",
          says: "The last update stopped before it changed anything. {detail}",
          fix: { ...seeUpdate, label: "Try again" },
        },
        "went-back": {
          level: "warn",
          says: "The last update did not work, so eido went back to the version before it.",
          means: "Nothing was lost. {detail}",
          fix: seeUpdate,
        },
        stuck: {
          level: "stop",
          says: "The last update did not finish, and eido could not go back by itself.",
          means:
            "Your data is safe, and there is a copy from before the update. {detail}",
          fix: {
            kind: "terminal",
            label: "Finish it in Terminal",
            command: "pnpm stack:update",
          },
        },
      },
    },
    {
      // Why the update card cannot install by itself: StackUpdate.blocked, with dashes.
      id: "updates.install",
      codes: {
        ready: { level: "ok", says: "eido can update itself." },
        "split-plane": {
          level: "note",
          says: "This Mac runs eido under accounts of its own, so updates go in through Terminal.",
          fix: guide("How to update", "infra/plane-split.md"),
        },
        "no-login-agent": {
          level: "note",
          says: "eido can update itself once it starts when you log in.",
          fix: {
            kind: "terminal",
            label: "Start eido at login",
            command: "pnpm stack:install",
          },
        },
        "no-running-version": {
          level: "note",
          says: "eido does not know which version is running.",
          means:
            "One update in Terminal settles it. After that they work here.",
          fix: inTerminal,
        },
        "newer-node-needed": {
          level: "warn",
          says: "The next eido needs a newer Node on this Mac.",
          means: "You stay on the version you have until then.",
          fix: {
            kind: "terminal",
            label: "Update Node",
            command: "brew upgrade node || brew install node",
          },
        },
        "disk-full": {
          level: "warn",
          says: "There is too little room on the disk for an update.",
          means:
            "It needs 6 GB for a moment, to keep the old version beside it.",
          fix: {
            kind: "repair",
            label: "Remove old versions of eido",
            repair: "clean-old-versions",
          },
        },
        unsupported: {
          level: "note",
          says: "On this kind of computer updates go in through Terminal.",
          fix: inTerminal,
        },
      },
    },
    {
      id: "updates.daily",
      codes: {
        on: { level: "ok", says: "eido looks for updates once a day." },
        off: {
          level: "off",
          says: "eido looks for updates only when you ask.",
        },
      },
    },
  ],
})
