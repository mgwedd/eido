import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "No new Proton mail reaches eido."

const enterPassword = openConnection("Enter the Bridge password", "proton-mail")

const keepRunning = {
  kind: "terminal",
  label: "Start Bridge",
  command: "pnpm --filter @eido/infra bridge install",
} as const

// Only one Bridge can run at a time, so eido's own goes first and comes back once the person is done.
const signIn = {
  kind: "terminal",
  label: "Open Bridge in Terminal",
  command: `pnpm --filter @eido/infra bridge uninstall && "/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge" --cli; ${keepRunning.command}`,
} as const

const trust = {
  kind: "terminal",
  label: "Trust this Bridge",
  command: "pnpm --filter @eido/infra bridge trust",
} as const

export const protonMail = defineFeature({
  id: "proton-mail",
  title: "Proton Mail",
  group: "mail",
  tip: "eido reads your Proton mail through Proton Mail Bridge, Proton's own app, on this Mac.",
  steps: [
    {
      id: "bridge-app",
      version: 1,
      title: "Install Proton Mail Bridge",
      how: "Bridge needs a paid Proton plan. In its settings, turn off its own start at login: eido starts it.",
      only: { platform: "darwin" },
      action: {
        kind: "link",
        label: "Get Bridge",
        url: "https://proton.me/mail/bridge",
      },
      done: {
        check: "proton-mail.bridge",
        codes: [
          "running",
          "installed",
          "opened",
          "not-signed-in",
          "stopped",
          "two-copies",
        ],
      },
    },
    {
      id: "bridge-sign-in",
      version: 1,
      title: "Sign in to Bridge",
      how: "If Bridge is open, quit it first. Type login and follow it, then info. Keep the username, the two ports and the password it shows for the next steps. Then type exit.",
      only: { platform: "darwin" },
      action: signIn,
      done: {
        check: "proton-mail.bridge",
        codes: ["running", "opened", "stopped", "two-copies"],
      },
    },
    {
      id: "bridge-start",
      version: 1,
      title: "Keep Bridge running",
      tip: "Bridge then runs in the background and starts when you log in. If its window is open, quit it first.",
      only: { platform: "darwin" },
      action: keepRunning,
      done: { check: "proton-mail.bridge", codes: ["running"] },
    },
    {
      id: "account",
      version: 1,
      title: "Tell eido which account",
      how: "Bridge shows the first three when you type info.",
      action: {
        kind: "setting",
        label: "Save",
        settings: [
          { key: "EIDO_BRIDGE_USERNAME", ask: "Username from Bridge" },
          {
            key: "EIDO_BRIDGE_IMAP_PORT",
            ask: "IMAP port from Bridge",
            hint: "1143",
          },
          {
            key: "EIDO_BRIDGE_SMTP_PORT",
            ask: "SMTP port from Bridge",
            hint: "1025",
          },
          {
            key: "EIDO_PROTON_USERNAME",
            ask: "Your Proton address",
            hint: "you@example.com",
          },
        ],
      },
      done: {
        check: "proton-mail.account",
        codes: ["set", "not-trusted", "not-read"],
      },
    },
    {
      id: "trust",
      version: 1,
      title: "Trust the Bridge on this Mac",
      tip: "eido remembers this Bridge's certificate, and gives your Bridge password to no other.",
      only: { platform: "darwin" },
      action: trust,
      done: { check: "proton-mail.account", codes: ["set"] },
    },
    {
      id: "password",
      version: 1,
      title: "Give eido the Bridge password",
      how: "It is the password Bridge made, not the one of your Proton account.",
      opens: [
        "eido can read all your Proton mail on this Mac. It sends only what you approve.",
      ],
      action: enterPassword,
      done: { check: "proton-mail.connection", codes: CONNECTED },
    },
  ],
  checks: [
    {
      id: "proton-mail.bridge",
      codes: {
        running: { level: "ok", says: "Bridge is running." },
        missing: { level: "off", says: "Bridge is not installed." },
        installed: {
          level: "off",
          says: "Bridge is installed, and nobody has signed in to it.",
        },
        // It may be there for another mail app, so nothing is wrong until eido is told to run it.
        opened: {
          level: "off",
          says: "Bridge is installed, and eido does not run it yet.",
        },
        "two-copies": {
          level: "warn",
          says: "Two copies of Bridge start on this Mac and get in each other's way.",
          means: `${lost} In Bridge's settings, turn off its own start at login, then quit it.`,
          fix: { ...keepRunning, label: "Start eido's copy" },
        },
        "not-signed-in": {
          level: "warn",
          says: "Nobody is signed in to Bridge.",
          means: lost,
          fix: { ...signIn, label: "Sign in to Bridge" },
        },
        stopped: {
          level: "warn",
          says: "Bridge is not running.",
          means: lost,
          fix: keepRunning,
        },
      },
    },
    {
      id: "proton-mail.account",
      codes: {
        set: { level: "ok", says: "eido knows which Proton account to read." },
        off: { level: "off", says: "No Proton account is set." },
        "not-trusted": {
          level: "warn",
          says: "eido knows your account, but not yet this Bridge.",
          means: "It does not give the password to a Bridge it does not know.",
          fix: trust,
          unfinished: true,
        },
        "not-read": {
          level: "warn",
          says: "eido was never told which mailbox to read.",
          means: "Proton Mail looks connected, and no mail comes in.",
          fix: {
            kind: "setting",
            label: "Set the mailbox",
            settings: [
              {
                key: "EIDO_PROTON_USERNAME",
                ask: "Your Proton address",
                hint: "you@example.com",
              },
            ],
          },
        },
      },
    },
    connection({
      id: "proton-mail",
      name: "Proton Mail",
      lost,
      again: enterPassword,
      after: ["proton-mail.bridge", "proton-mail.account"],
      refused: {
        level: "warn",
        says: "Bridge refused the password eido has.",
        means: `${lost} Bridge makes a new password when you sign in to it again.`,
        fix: enterPassword,
      },
      notAnswering: {
        level: "warn",
        says: "Bridge is not answering.",
        means: `${lost} eido connects again within a minute once Bridge is back.`,
        fix: { ...keepRunning, label: "Restart Bridge" },
      },
      extra: {
        "certificate-changed": {
          level: "warn",
          says: "Bridge shows a new certificate, so eido stopped trusting it.",
          means: `This happens after Bridge is installed again. ${lost} When you trust it, eido deletes the old Bridge password, and you enter the new one.`,
          fix: trust,
        },
      },
    }),
    sync({ id: "proton-mail", name: "Proton Mail", what: "emails" }),
  ],
})
