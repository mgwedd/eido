import { defineFeature } from "../model"

const addDevice = {
  kind: "open",
  label: "Add a device",
  thing: "devices",
} as const

const firstCode = {
  kind: "terminal",
  label: "Get a code for your phone",
  command: "pnpm stack:gate enrol-code",
} as const

export const passkeys = defineFeature({
  id: "passkeys",
  title: "Passkeys and recovery",
  group: "safety",
  needed: true,
  tip: "Your passkey is how eido knows an approval came from you. It stays on your device, and eido never sees your face or fingerprint.",
  steps: [
    {
      id: "first",
      version: 1,
      title: "Make your passkey",
      how: "Open eido's address on your phone and type the code. It works once, for ten minutes.",
      opens: ["This device can sign in to eido and approve what it does."],
      action: firstCode,
      done: { check: "passkeys.count", codes: ["one", "several"] },
    },
    {
      // Before the recovery key, which goes there too. Nothing can prove it, and it is only advice.
      id: "password-manager",
      version: 1,
      title: "Keep your passwords in a password manager",
      tip: "It makes a strong password for each site and fills it in only where it belongs. Any one will do, also the one in your browser or your phone.",
      optional: true,
      action: { kind: "open", label: "Open yours", thing: "passwords" },
    },
    {
      // Nothing can prove it: eido keeps no trace of whether the key was saved. So it is ticked.
      id: "recovery-key",
      version: 1,
      title: "Keep your recovery key somewhere safe",
      how: "eido shows it once, when you make the first passkey. If you no longer have it, add a second device instead.",
      action: {
        kind: "open",
        label: "See how recovery works",
        thing: "recovery",
      },
      firstTime: true,
    },
    {
      id: "second",
      version: 1,
      title: "Add a second device",
      tip: "If you lose one, the other still opens eido at once.",
      opens: ["The second device can approve everything the first one can."],
      optional: true,
      action: addDevice,
      done: { check: "passkeys.count", codes: ["several"] },
    },
  ],
  checks: [
    {
      id: "passkeys.count",
      codes: {
        several: { level: "ok", says: "More than one device can open eido." },
        one: {
          level: "note",
          says: "Only one device can open eido.",
          means:
            "If you lose it, getting back in takes your recovery key and a day's wait.",
          fix: addDevice,
        },
        none: {
          level: "stop",
          says: "No device can open eido.",
          means: "Nothing can be approved until one has a passkey.",
          fix: firstCode,
        },
      },
    },
    {
      id: "passkeys.recovery",
      codes: {
        ready: { level: "ok", says: "Your recovery key works." },
        none: {
          level: "warn",
          says: "There is no recovery key for this eido.",
          means:
            "If you lose your only device, nobody can get back in. A second device prevents that.",
          // Not the words of the step: left for later there, this still has to be told.
          fix: { ...addDevice, label: "Add a second device" },
        },
        started: {
          level: "warn",
          says: "Someone is using your recovery key to add a new device.",
          means: "It can finish on {detail}. If it is not you, cancel it now.",
          fix: { kind: "open", label: "See the recovery", thing: "recovery" },
        },
      },
    },
  ],
})
