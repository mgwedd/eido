import { defineFeature } from "../model"

export const updates = defineFeature({
  id: "updates",
  title: "Updates",
  group: "start",
  tip: "eido can look for a newer version once a day. Nothing is installed until you approve it with your passkey.",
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
      id: "updates.daily",
      codes: {
        on: { level: "ok", says: "eido looks for updates once a day." },
        off: {
          level: "off",
          says: "eido looks for updates only when you ask.",
        },
      },
    },
    {
      id: "updates.version",
      codes: {
        current: { level: "ok", says: "eido is up to date." },
        available: {
          level: "note",
          says: "A newer eido is ready to install.",
          fix: { kind: "open", label: "See what's new", thing: "update" },
        },
        "not-running": {
          level: "warn",
          says: "A newer version is on this Mac, but the old one is still running.",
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
        "went-back": {
          level: "warn",
          says: "The last update did not start, so eido went back to the version before it.",
          means: "Nothing was lost. {detail}",
          fix: { kind: "open", label: "See what happened", thing: "update" },
        },
        stuck: {
          level: "stop",
          says: "The last update did not finish, and eido could not go back by itself.",
          means: "{detail}",
          fix: {
            kind: "terminal",
            label: "Repair in Terminal",
            command: "pnpm stack:doctor",
          },
        },
      },
    },
  ],
})
