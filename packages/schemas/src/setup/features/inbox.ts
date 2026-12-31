import { defineFeature } from "../model"

const openInbox = <const Label extends string>(label: Label) =>
  ({ kind: "open", label, thing: "inbox" }) as const

export const inbox = defineFeature({
  id: "inbox",
  title: "Clear the inbox",
  group: "mail",
  tip: "eido sorts your inbox into groups. You approve what goes, nothing is deleted, and you can put it back for 30 days.",
  steps: [
    {
      id: "mailbox",
      version: 1,
      title: "Let eido clear your inbox",
      tip: "Open Proton Mail or Gmail and approve what it may do. Nothing moves until you clear a group.",
      opens: [
        "eido can archive, file, label and mark read the emails you approve. It can't delete any.",
      ],
      action: {
        kind: "open",
        label: "Open your connections",
        thing: "connections",
      },
      done: { check: "inbox.mailbox", codes: ["on"] },
    },
    {
      id: "first-read",
      version: 1,
      title: "Look over your inbox in groups",
      tip: "The first read of a large inbox can take a while. It goes on in the background.",
      optional: true,
      action: openInbox("Read my inbox"),
      done: { check: "inbox.read", codes: ["read"] },
    },
  ],
  checks: [
    {
      id: "inbox.mailbox",
      codes: {
        on: { level: "ok", says: "eido can clear your inbox." },
        off: { level: "off", says: "No mailbox is connected." },
        // The connection's own check says that its new setup waits, so this one adds no problem.
        "needs-setup": {
          level: "off",
          says: "eido can't clear {detail} yet. Its new setup waits for your yes.",
        },
      },
    },
    {
      id: "inbox.read",
      after: ["proton-mail.connection", "gmail.connection"],
      codes: {
        read: { level: "ok", says: "Your inbox is sorted into groups." },
        never: { level: "off", says: "Your inbox was not sorted yet." },
        failing: {
          level: "note",
          says: "eido could not read your inbox the last time it tried.",
          means: "The groups you see may be old.",
          fix: openInbox("Read my inbox again"),
        },
      },
    },
    {
      id: "inbox.batch",
      after: ["vault.checkpoint", "proton-mail.connection", "gmail.connection"],
      codes: {
        none: { level: "ok", says: "Nothing is being cleared." },
        running: { level: "ok", says: "eido is working through your inbox." },
        paused: {
          level: "note",
          says: "Clearing your inbox is paused, because eido can't reach {detail}.",
          means:
            "Nothing is lost. It goes on by itself when the mailbox is back.",
          fix: openInbox("See where it stands"),
        },
      },
    },
  ],
})
