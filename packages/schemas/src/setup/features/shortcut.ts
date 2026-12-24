import { defineFeature } from "../model"

const install = {
  kind: "terminal",
  label: "Set up the short address",
  command: "pnpm stack:shortcut install",
} as const

export const shortcut = defineFeature({
  id: "shortcut",
  title: "Short address",
  group: "devices",
  tip: "Type eido in the browser on any of your devices instead of the long address.",
  steps: [
    {
      id: "tool",
      version: 1,
      title: "Install the helper for the short address",
      tip: "It is a second, separate copy of Tailscale. Your Tailscale app stays as it is.",
      only: { platform: "darwin" },
      action: {
        kind: "terminal",
        label: "Install it",
        command: "brew install tailscale && brew unlink tailscale",
      },
      done: {
        check: "shortcut.address",
        codes: ["on", "key-expiring", "stopped", "wrong-address"],
      },
      ticks: true,
    },
    {
      id: "address",
      version: 1,
      title: "Turn on the short address",
      tip: "Tailscale asks you in the browser to approve a new device. Turn off its key expiry there, or it ends after some months.",
      only: { platform: "darwin" },
      opens: [
        "A second device named eido joins your Tailscale. It only forwards to eido.",
      ],
      action: install,
      done: {
        check: "shortcut.address",
        codes: ["on", "key-expiring", "stopped", "wrong-address"],
      },
    },
  ],
  checks: [
    {
      id: "shortcut.address",
      after: ["phone-access.tailscale"],
      codes: {
        on: { level: "ok", says: "The short address works." },
        off: { level: "off", says: "There is no short address." },
        stopped: {
          level: "warn",
          says: "The short address does not answer.",
          means: "The long address still works.",
          fix: { ...install, label: "Set it up again" },
        },
        "wrong-address": {
          level: "warn",
          says: "The short address leads to an old address of eido.",
          means: "The long address still works.",
          fix: { ...install, label: "Set it up again" },
        },
        "key-expiring": {
          level: "warn",
          says: "The short address stops working on {detail}.",
          means:
            "Turn off the key expiry of the device named eido at Tailscale.",
          fix: {
            kind: "link",
            label: "Open Tailscale's machines",
            url: "https://login.tailscale.com/admin/machines",
          },
        },
      },
    },
  ],
})
