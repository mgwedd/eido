import { defineFeature } from "../model"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "New bank transactions do not reach eido."
const enterToken = openConnection("Enter a setup token", "simplefin")

const bridge = {
  kind: "link",
  label: "Open SimpleFIN Bridge",
  url: "https://beta-bridge.simplefin.org",
} as const

const assign = openConnection("Say whose they are", "simplefin")

export const simplefin = defineFeature({
  id: "simplefin",
  title: "Bank accounts",
  group: "money",
  tip: "SimpleFIN is a paid service that gives eido a read-only view of your banks. eido can never move money.",
  steps: [
    {
      id: "token",
      version: 1,
      title: "Connect your banks at SimpleFIN",
      tip: "Then make a setup token there and copy it. It works once.",
      opens: ["SimpleFIN sees the accounts you connect there."],
      action: bridge,
      done: { check: "simplefin.connection", codes: CONNECTED },
      ticks: true,
    },
    {
      id: "turn-on",
      version: 1,
      title: "Turn on bank accounts in eido",
      action: {
        kind: "setting",
        label: "Turn on",
        settings: [{ key: "EIDO_GATE_SIMPLEFIN", value: "1" }],
      },
      done: { check: "simplefin.setting", codes: ["on"] },
    },
    {
      id: "connect",
      version: 1,
      title: "Give eido the setup token",
      opens: [
        "eido can read balances and transactions of those accounts, and nothing else.",
      ],
      action: enterToken,
      done: { check: "simplefin.connection", codes: CONNECTED },
    },
    {
      id: "accounts",
      version: 1,
      title: "Say whose each account is",
      tip: "eido keeps no transaction of an account until you say whether it is yours or a company's.",
      action: assign,
      done: {
        check: "simplefin.accounts",
        codes: ["assigned", "bank-problem"],
      },
    },
  ],
  checks: [
    {
      id: "simplefin.setting",
      codes: {
        on: { level: "ok", says: "Bank accounts are turned on." },
        off: { level: "off", says: "Bank accounts are turned off." },
        "token-only": {
          level: "warn",
          says: "eido has a SimpleFIN token, but bank accounts are turned off.",
          means: lost,
          fix: {
            kind: "setting",
            label: "Turn on",
            settings: [{ key: "EIDO_GATE_SIMPLEFIN", value: "1" }],
          },
          unfinished: true,
        },
      },
    },
    connection({
      id: "simplefin",
      name: "SimpleFIN",
      lost,
      again: enterToken,
      refused: {
        level: "warn",
        says: "SimpleFIN no longer lets eido in.",
        means: `${lost} Make a new setup token there and enter it here.`,
        fix: enterToken,
      },
      extra: {
        "payment-due": {
          level: "warn",
          says: "SimpleFIN wants to be paid before it answers.",
          means: `${lost} eido goes on by itself once it is paid.`,
          fix: bridge,
        },
      },
    }),
    {
      id: "simplefin.accounts",
      codes: {
        assigned: { level: "ok", says: "eido knows whose each account is." },
        waiting: {
          level: "warn",
          says: "Accounts waiting for you to say whose they are: {detail}.",
          means: "eido keeps none of their transactions until you do.",
          fix: assign,
        },
        "bank-problem": {
          level: "warn",
          says: "SimpleFIN cannot reach one of your banks.",
          means:
            "The bank often wants you to sign in again at SimpleFIN. The others go on.",
          fix: bridge,
        },
      },
    },
    sync({
      id: "simplefin",
      name: "your bank accounts",
      what: "transactions",
      owner: assign,
    }),
  ],
})
