import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "Invitations sent to your Proton address wait."

// One card and one Bridge password for both Proton connections.
const enterPassword = openConnection("Enter the Bridge password", "proton-mail")

export const protonCalendar = defineFeature({
  id: "proton-calendar",
  title: "Proton Calendar",
  group: "calendar",
  tip: "Proton does not let other apps open its calendar. eido works with the invitations that come by mail, and can send some.",
  steps: [
    {
      id: "connect",
      version: 1,
      title: "Connect invitations",
      tip: "Set up Proton Mail first. It is the same Bridge password.",
      opens: [
        "eido can read invitations in your Proton mail. It answers or sends one only when you approve it.",
      ],
      action: enterPassword,
      done: { check: "proton-calendar.connection", codes: CONNECTED },
    },
  ],
  checks: [
    connection({
      id: "proton-calendar",
      name: "Proton Calendar",
      lost,
      again: enterPassword,
      refused: {
        level: "warn",
        says: "Bridge refused the password eido has for invitations.",
        means: lost,
        fix: enterPassword,
      },
      notAnswering: {
        level: "warn",
        says: "Bridge is not answering, so invitations cannot be read.",
        means: `${lost} eido connects again within a minute once Bridge is back.`,
        fix: {
          kind: "terminal",
          label: "Restart Bridge",
          command: "pnpm --filter @eido/infra bridge install",
        },
      },
    }),
    sync({
      id: "proton-calendar",
      name: "Proton Calendar",
      what: "invitations",
    }),
  ],
})
