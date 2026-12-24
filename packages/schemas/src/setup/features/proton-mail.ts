import { defineFeature } from "../model"

const reconnect = {
  kind: "open",
  label: "Enter the Bridge password",
  thing: "connections",
  params: { connector: "proton-mail" },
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
      tip: "Bridge needs a paid Proton plan. In its settings, turn off its own start at login: eido starts it.",
      only: { platform: "darwin" },
      action: {
        kind: "link",
        label: "Get Bridge",
        url: "https://proton.me/mail/bridge",
      },
      done: {
        check: "proton-mail.bridge",
        codes: ["running", "not-signed-in", "stopped"],
      },
    },
    {
      id: "bridge-sign-in",
      version: 1,
      title: "Sign in to Bridge",
      tip: "At Bridge's prompt type login, then info. Keep the username, the two ports and the Bridge password it shows for the next step, then type exit.",
      only: { platform: "darwin" },
      action: {
        kind: "terminal",
        label: "Open Bridge in Terminal",
        command:
          '"/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge" --cli',
      },
      done: { check: "proton-mail.bridge", codes: ["running", "stopped"] },
    },
    {
      id: "bridge-start",
      version: 1,
      title: "Keep Bridge running",
      only: { platform: "darwin" },
      action: {
        kind: "terminal",
        label: "Start Bridge at login",
        command: "pnpm --filter @eido/infra bridge install",
      },
      done: { check: "proton-mail.bridge", codes: ["running"] },
    },
    {
      id: "account",
      version: 1,
      title: "Tell eido which account",
      action: {
        kind: "setting",
        label: "Save",
        settings: [
          { key: "EIDO_BRIDGE_USERNAME", ask: "Username from Bridge" },
          { key: "EIDO_BRIDGE_IMAP_PORT", ask: "IMAP port", hint: "1143" },
          { key: "EIDO_BRIDGE_SMTP_PORT", ask: "SMTP port", hint: "1025" },
        ],
      },
      done: { check: "proton-mail.account", codes: ["set"] },
    },
    {
      id: "password",
      version: 1,
      title: "Give eido the Bridge password",
      opens: [
        "eido can read all your Proton mail on this Mac, and send only what you approve.",
      ],
      action: reconnect,
      done: { check: "proton-mail.connection", codes: ["healthy"] },
    },
  ],
  checks: [
    {
      id: "proton-mail.bridge",
      codes: {
        running: { level: "ok", says: "Bridge is running." },
        missing: { level: "off", says: "Bridge is not installed." },
        "not-signed-in": {
          level: "warn",
          says: "Nobody is signed in to Bridge.",
          means: "No new Proton mail reaches eido.",
          fix: {
            kind: "terminal",
            label: "Sign in to Bridge",
            command:
              '"/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge" --cli',
          },
        },
        stopped: {
          level: "warn",
          says: "Bridge is not running.",
          means: "No new Proton mail reaches eido.",
          fix: {
            kind: "terminal",
            label: "Start Bridge",
            command: "pnpm --filter @eido/infra bridge install",
          },
        },
      },
    },
    {
      id: "proton-mail.account",
      codes: {
        set: { level: "ok", says: "eido knows which Proton account to read." },
        off: { level: "off", says: "No Proton account is set." },
        "not-read": {
          level: "warn",
          says: "eido is connected to Bridge but was never told which mailbox to read.",
          means: "Proton Mail looks connected, and no mail comes in.",
          fix: {
            kind: "setting",
            label: "Set the mailbox",
            settings: [
              { key: "EIDO_PROTON_USERNAME", ask: "Your Proton address" },
            ],
          },
        },
      },
    },
    {
      id: "proton-mail.connection",
      codes: {
        healthy: { level: "ok", says: "Proton Mail is connected." },
        off: { level: "off", says: "Proton Mail is not connected." },
        "password-refused": {
          level: "warn",
          says: "Bridge refused the password eido has.",
          means: "No new Proton mail reaches eido until you enter it again.",
          fix: reconnect,
        },
        "not-answering": {
          level: "warn",
          says: "Bridge is not answering.",
          means: "No new Proton mail reaches eido.",
          fix: {
            kind: "terminal",
            label: "Restart Bridge",
            command: "pnpm --filter @eido/infra bridge install",
          },
        },
        "certificate-changed": {
          level: "warn",
          says: "Bridge has a new certificate, so eido stopped trusting it.",
          means:
            "This happens after Bridge is reinstalled. No mail comes in until you confirm it.",
          fix: reconnect,
        },
        "not-reading": {
          level: "warn",
          says: "Proton Mail is connected, but the last {detail} tries to read new mail failed.",
          fix: reconnect,
        },
      },
    },
  ],
})
