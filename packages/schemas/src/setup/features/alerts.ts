import { defineFeature } from "../model"

const thisDevice = {
  kind: "open",
  label: "Turn on alerts here",
  thing: "devices",
} as const

const contact = {
  kind: "setting",
  label: "Save",
  settings: [
    {
      key: "EIDO_PUSH_VAPID_SUBJECT",
      ask: "Your email address",
      hint: "mailto:you@example.com",
    },
  ],
} as const

export const alerts = defineFeature({
  id: "alerts",
  title: "Alerts",
  group: "start",
  tip: "An alert says that something waits for you, never what it is about.",
  steps: [
    {
      id: "contact",
      version: 1,
      title: "Give eido a contact address for alerts",
      tip: "Apple and Google ask for one, to reach whoever sends the alerts if something goes wrong.",
      opens: [
        "The company that carries your phone's alerts sees this address.",
      ],
      action: contact,
      done: { check: "alerts.sender", codes: ["set"] },
    },
    {
      id: "device",
      version: 1,
      title: "Turn on alerts on your phone",
      tip: "On an iPhone, add eido to the Home Screen first and open it from there.",
      action: thisDevice,
      done: { check: "alerts.devices", codes: ["on"] },
    },
  ],
  checks: [
    {
      id: "alerts.sender",
      after: ["vault.checkpoint"],
      codes: {
        set: { level: "ok", says: "eido can send alerts." },
        off: { level: "off", says: "Alerts are not set up." },
        "no-key": {
          level: "warn",
          says: "eido cannot read the key it signs alerts with.",
          means: "No device gets an alert.",
          fix: {
            kind: "terminal",
            label: "Open eido's keychain",
            command: "pnpm stack:keychain",
          },
        },
      },
    },
    {
      id: "alerts.devices",
      codes: {
        on: { level: "ok", says: "Alerts reach {detail}." },
        none: {
          level: "warn",
          says: "No device gets eido's alerts.",
          means: "Something can wait for you without you knowing.",
          fix: thisDevice,
          unfinished: true,
        },
      },
    },
    {
      id: "alerts.delivery",
      after: ["alerts.sender", "alerts.devices"],
      codes: {
        ok: { level: "ok", says: "The last alert was delivered." },
        retrying: {
          level: "note",
          says: "The last alert has not gone out yet.",
          means: "eido keeps trying. The Mac may be offline.",
        },
        unreliable: {
          level: "note",
          says: "In the delivery test, alerts came late or not at all.",
          means: "Look in eido now and then for what waits for you.",
        },
        failing: {
          level: "warn",
          says: "The last alerts were turned away.",
          means:
            "Your phone may have dropped eido. Turn alerts on again there.",
          fix: thisDevice,
        },
      },
    },
  ],
})
