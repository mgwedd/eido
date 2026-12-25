import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection } from "./shared"

const lost = "Invitations sent to your Proton address wait."

// One card and one Bridge password for both Proton connections.
const enterPassword = openConnection("Enter the Bridge password", "proton-mail")

const sayAddress = {
  kind: "setting",
  label: "Save",
  settings: [
    {
      key: "EIDO_PROTON_CALENDAR_OWNER_ADDRESS",
      ask: "Address your invitations go to",
      hint: "you@example.com",
    },
  ],
} as const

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
      how: "Set up Proton Mail first. It is the same Bridge password.",
      opens: ["eido can read the invitations in your Proton mail."],
      action: enterPassword,
      done: { check: "proton-calendar.connection", codes: CONNECTED },
    },
    {
      id: "address",
      version: 1,
      title: "Let eido put events in your calendar",
      tip: "Proton has no other way in: eido mails you an invitation from the account in Bridge, and you accept it in Proton Calendar.",
      optional: true,
      opens: [
        "eido can send invitations to this address by itself. It asks you before one goes to anybody else.",
      ],
      action: sayAddress,
      done: { check: "proton-calendar.address", codes: ["set"] },
    },
  ],
  checks: [
    {
      id: "proton-calendar.address",
      codes: {
        set: { level: "ok", says: "eido knows where to send invitations." },
        off: {
          level: "off",
          says: "eido does not put events in your Proton calendar.",
        },
      },
    },
    connection({
      id: "proton-calendar",
      name: "Proton Calendar",
      lost,
      again: enterPassword,
      after: ["proton-mail.bridge", "proton-mail.connection"],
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
  ],
})
