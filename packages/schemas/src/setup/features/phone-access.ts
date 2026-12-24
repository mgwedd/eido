import { defineFeature } from "../model"
import { guide } from "./shared"

const applyRoutes = {
  kind: "repair",
  label: "Put the address back",
  repair: "apply-routes",
} as const

const routesByHand = {
  kind: "terminal",
  label: "See what is there",
  command: "pnpm --filter @eido/infra serve-routes check",
} as const

const openTailscale = {
  kind: "terminal",
  label: "Open Tailscale",
  command: "open -a Tailscale",
} as const

const webSignIn = guide("How to set it up", "docs/auth0-setup.md")

export const phoneAccess = defineFeature({
  id: "phone-access",
  title: "Your phone's way in",
  group: "start",
  needed: true,
  tip: "Tailscale joins your own devices into a private network. eido can be opened only from there, never from the open internet.",
  steps: [
    {
      id: "tailscale",
      version: 1,
      title: "Install Tailscale and sign in",
      tip: "Do the same on your phone, with the same account.",
      action: {
        kind: "link",
        label: "Get Tailscale",
        url: "https://tailscale.com/download",
      },
      done: {
        check: "phone-access.tailscale",
        codes: ["running", "key-expiring", "no-name", "no-https"],
      },
    },
    {
      id: "address",
      version: 1,
      title: "Give eido its address",
      opens: [
        "Every device signed in to your Tailscale can open eido's address. Getting in still takes your passkey.",
      ],
      action: { ...applyRoutes, label: "Set the address" },
      done: { check: "phone-access.address", codes: ["ok"] },
    },
  ],
  checks: [
    {
      id: "phone-access.tailscale",
      codes: {
        running: { level: "ok", says: "Tailscale is connected." },
        missing: {
          level: "stop",
          says: "Tailscale is not installed on this Mac.",
          means: "No phone or other computer can open eido.",
          fix: {
            kind: "link",
            label: "Get Tailscale",
            url: "https://tailscale.com/download",
          },
        },
        stopped: {
          level: "stop",
          says: "Tailscale is not running on this Mac.",
          means: "No phone or other computer can open eido.",
          fix: openTailscale,
        },
        "signed-out": {
          level: "stop",
          says: "Tailscale is signed out on this Mac.",
          means: "No phone or other computer can open eido.",
          fix: {
            kind: "terminal",
            label: "Sign in to Tailscale",
            command: "tailscale up",
          },
        },
        "no-name": {
          level: "stop",
          says: "Tailscale does not give this Mac a name.",
          means: "eido's address does not work without one.",
          fix: {
            kind: "terminal",
            label: "Turn names on",
            command: "tailscale set --accept-dns=true",
          },
        },
        "no-https": {
          level: "stop",
          says: "Tailscale has no certificate for eido's address.",
          means:
            "Your phone's browser refuses to open it. Turn on HTTPS certificates at Tailscale.",
          fix: {
            kind: "link",
            label: "Open Tailscale's settings",
            url: "https://login.tailscale.com/admin/dns",
          },
        },
        "key-expiring": {
          level: "warn",
          says: "Tailscale signs this Mac out on {detail}.",
          means:
            "Your phone cannot open eido after that. You can turn the expiry off for this Mac.",
          fix: {
            kind: "link",
            label: "Open Tailscale's machines",
            url: "https://login.tailscale.com/admin/machines",
          },
        },
      },
    },
    {
      id: "phone-access.address",
      after: ["phone-access.tailscale"],
      codes: {
        ok: { level: "ok", says: "eido answers at its own address." },
        missing: {
          level: "stop",
          says: "eido's address does not lead to eido.",
          means: "Your phone cannot open it.",
          fix: applyRoutes,
        },
        public: {
          level: "stop",
          says: "Anyone on the internet can open eido's address.",
          means:
            "They still cannot sign in without your passkey, but it should be private.",
          fix: {
            kind: "terminal",
            label: "Close it to the internet",
            command: "tailscale funnel --https=8443 off",
          },
        },
        taken: {
          level: "stop",
          says: "Something else uses eido's address on this Mac.",
          means:
            "Your phone cannot open eido. eido does not remove what it did not put there.",
          fix: routesByHand,
        },
        "not-checked": {
          level: "note",
          says: "Tailscale did not say where eido's address leads.",
        },
      },
    },
    {
      id: "phone-access.sign-in",
      codes: {
        passkey: { level: "ok", says: "You sign in with your passkey." },
        ok: { level: "ok", says: "The extra web sign-in is set up." },
        missing: {
          level: "warn",
          says: "The extra web sign-in is on, but its settings are missing.",
          means: "The app cannot be opened until they are there.",
          fix: webSignIn,
        },
        incomplete: {
          level: "warn",
          says: "The extra web sign-in is only half set up.",
          means: "{detail} of its settings have no value, so signing in fails.",
          fix: webSignIn,
        },
        "wrong-address": {
          level: "warn",
          says: "The extra web sign-in does not know eido's address.",
          means: "Signing in fails at the last step.",
          fix: webSignIn,
        },
      },
    },
  ],
})
