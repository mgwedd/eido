import { defineFeature } from "../model"
import { guide } from "./shared"

const setUpAlerts = guide(
  "How to set up alerts",
  "docs/push-reliability.md#native-app-push-apns"
)

export const iphone = defineFeature({
  id: "iphone",
  title: "iPhone app",
  group: "devices",
  tip: "You can use eido in the browser on any phone. The app adds Face ID, talking to eido and Siri. You build it yourself, with Xcode.",
  steps: [
    {
      id: "build",
      version: 1,
      title: "Put the app on your iPhone",
      how: "It takes a Mac with Xcode and an Apple developer account.",
      action: guide("How to build it", "apps/ios/README.md"),
      done: { check: "iphone.app", codes: ["enrolled"] },
      ticks: true,
    },
    {
      id: "enrol",
      version: 1,
      title: "Add the app as a device",
      how: "Make a code on the card and type it in the app, with eido's address.",
      opens: [
        "The app can sign in to eido and ask it questions, with your Face ID.",
      ],
      action: { kind: "open", label: "Make a code", thing: "devices" },
      done: { check: "iphone.app", codes: ["enrolled"] },
    },
    {
      id: "alerts",
      version: 1,
      title: "Turn on alerts for the app",
      tip: "Apple needs a key from your developer account for this.",
      optional: true,
      opens: [
        "Apple carries the alerts. They say that something waits, never what.",
      ],
      action: setUpAlerts,
      done: { check: "iphone.alerts", codes: ["on"] },
    },
  ],
  checks: [
    {
      id: "iphone.app",
      codes: {
        enrolled: { level: "ok", says: "The iPhone app can open eido." },
        off: { level: "off", says: "The iPhone app is not set up." },
      },
    },
    {
      id: "iphone.alerts",
      after: ["alerts.sender"],
      codes: {
        on: { level: "ok", says: "The iPhone app gets alerts." },
        off: {
          level: "off",
          says: "Alerts for the iPhone app are not set up.",
        },
        "no-key": {
          level: "warn",
          says: "eido has no Apple key for the iPhone app's alerts.",
          means: "The app shows what waits only when you open it.",
          fix: {
            kind: "terminal",
            label: "Enter the Apple key",
            command: "pnpm stack:gate connect apns",
          },
        },
        refused: {
          level: "warn",
          says: "Apple does not accept eido's key for alerts.",
          means: "The app shows what waits only when you open it.",
          fix: setUpAlerts,
        },
        "no-device": {
          level: "warn",
          says: "The iPhone app is set up, but does not take alerts.",
          means:
            "Allow notifications for eido in the iPhone's settings, then open the app.",
          fix: setUpAlerts,
          unfinished: true,
        },
      },
    },
  ],
})
