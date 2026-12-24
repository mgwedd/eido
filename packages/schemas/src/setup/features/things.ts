import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "Your to-dos in eido are out of date."
const connect = openConnection("Connect Things", "things")

export const things = defineFeature({
  id: "things",
  title: "Things",
  group: "todos",
  tip: "eido asks the Things app on this Mac, so Things has to be open there.",
  steps: [
    {
      id: "connect",
      version: 1,
      title: "Connect Things",
      tip: "Open Things on the Mac first. macOS then asks there whether node may control Things. That is eido, so allow it.",
      only: { platform: "darwin" },
      opens: [
        "eido can read your to-dos and add new ones by itself. It changes one only when you approve it, or by the rules you signed.",
      ],
      action: connect,
      done: { check: "things.connection", codes: CONNECTED },
    },
  ],
  checks: [
    connection({
      id: "things",
      name: "Things",
      lost,
      again: connect,
      refused: {
        level: "warn",
        says: "macOS does not let eido use Things.",
        means: `${lost} After you allow it, press Connect on the card.`,
        fix: {
          kind: "mac",
          label: "Open Automation settings",
          pane: "automation",
          where: "Things, under node",
        },
      },
      notAnswering: {
        level: "warn",
        says: "Things is not answering.",
        means:
          "Look at the Mac's screen. Things may show a message, or macOS may be asking whether node may control it.",
        fix: connect,
      },
      extra: {
        "not-open": {
          level: "warn",
          says: "Things is not open on the Mac.",
          means: `${lost} eido goes on by itself once it is open.`,
          fix: {
            kind: "terminal",
            label: "Open Things",
            command: "open -a Things3",
          },
        },
      },
    }),
    sync({ id: "things", name: "Things", what: "to-dos" }),
  ],
})
