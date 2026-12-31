import { defineFeature } from "../model"
import { guide } from "./shared"

export const keepOpen = {
  kind: "terminal",
  label: "Unlock it and keep it open",
  command: "pnpm stack:keychain",
} as const

const create = {
  kind: "terminal",
  label: "Create the keychain",
  command: "pnpm stack:setup",
} as const

const restart = {
  kind: "terminal",
  label: "Restart eido",
  command: "pnpm stack:stop && pnpm stack:prod --background",
} as const

const recover = guide("How to put it right", "infra/control-checkpoint.md")

const paused = "eido reads nothing and does nothing until this is settled."

export const vault = defineFeature({
  id: "vault",
  title: "eido's own keychain",
  group: "safety",
  needed: true,
  tip: "Passwords, sign-ins and keys are kept in a Mac keychain of eido's own. Only one part of eido reads it: the one that asks for your approval.",
  steps: [
    {
      id: "create",
      version: 1,
      title: "Create eido's keychain",
      how: "Choose a new password for it and keep it in your password manager.",
      only: { platform: "darwin", plane: "single" },
      action: create,
      done: {
        check: "vault.keychain",
        codes: [
          "ready",
          "locked",
          "can-lock",
          "wrong-mode",
          "no-passphrase",
          "not-named",
        ],
      },
    },
    {
      id: "keep-open",
      version: 1,
      title: "Let eido open its keychain by itself",
      tip: "The password goes into your own login keychain, so eido can start while you are away.",
      only: { platform: "darwin", plane: "single" },
      action: keepOpen,
      done: { check: "vault.keychain", codes: ["ready"] },
    },
  ],
  checks: [
    {
      id: "vault.keychain",
      // Settings that cannot be read do not say where the keychain is.
      after: ["mac.settings"],
      codes: {
        ready: { level: "ok", says: "eido's keychain is open and private." },
        missing: {
          level: "stop",
          says: "eido has no keychain yet.",
          means: "It has nowhere safe to keep a password or a sign-in.",
          fix: create,
        },
        "not-named": {
          level: "stop",
          says: "eido's keychain is on this Mac, but eido's settings no longer say where.",
          means:
            "eido cannot start again until they do. Nothing in it is lost.",
          fix: { ...create, label: "Find it again" },
        },
        "not-a-file": {
          level: "stop",
          says: "What should be eido's keychain is something else.",
          means: "eido does not start with it.",
          fix: guide("How to make one", "infra/keychain-vault.md"),
        },
        locked: {
          level: "stop",
          says: "eido's keychain is locked.",
          means: "Every connection is paused, and nothing you approve can run.",
          fix: keepOpen,
        },
        "wrong-mode": {
          level: "stop",
          says: "Other accounts on this Mac can open the file of eido's keychain.",
          means: "eido does not start until only you can.",
          fix: { ...create, label: "Make it yours alone" },
        },
        "can-lock": {
          level: "warn",
          says: "The Mac can lock eido's keychain when it sleeps or after a while.",
          means: "Every connection stops when it does.",
          fix: keepOpen,
        },
        "no-passphrase": {
          level: "warn",
          says: "eido cannot open its keychain by itself after a restart.",
          means: "Every connection waits until you unlock it.",
          fix: keepOpen,
        },
        "test-vault": {
          level: "note",
          says: "Passwords are in a test file, not in a keychain.",
          means:
            "A real keychain needs a Mac. Use this only to try eido, not with your own accounts.",
        },
      },
    },
    {
      // The gate's reasons, as GateControlDenyReason names them, with dashes.
      id: "vault.checkpoint",
      after: ["vault.keychain"],
      codes: {
        verified: {
          level: "ok",
          says: "What you signed is exactly what eido follows.",
        },
        "keychain-locked": {
          level: "stop",
          says: "eido cannot check what you signed while its keychain is locked.",
          means: paused,
          fix: keepOpen,
        },
        "store-unreadable": {
          level: "stop",
          says: "eido cannot read its own record of what you signed.",
          means: paused,
          fix: keepOpen,
        },
        "second-instance": {
          level: "stop",
          says: "Two copies of eido are running.",
          means: paused,
          fix: restart,
        },
        "checkpoint-write-failed": {
          level: "stop",
          says: "eido could not save its record of what you signed.",
          means: paused,
          fix: restart,
        },
        "unsupported-transaction": {
          level: "stop",
          says: "eido stopped in the middle of a change you signed.",
          means: paused,
          fix: restart,
        },
        uninitialized: {
          level: "stop",
          says: "eido has data, but no record of what you signed.",
          means: `${paused} This happens after a restore or a new keychain.`,
          fix: recover,
        },
        "store-malformed": {
          level: "stop",
          says: "eido's record of what you signed is damaged.",
          means: paused,
          fix: recover,
        },
        "reverify-failed": {
          level: "stop",
          says: "A signature in eido's record does not check out.",
          means: paused,
          fix: recover,
        },
        "control-state-mismatch": {
          level: "stop",
          says: "eido's data does not match what you signed.",
          means: `${paused} This happens after a restore, or if something changed the data.`,
          fix: recover,
        },
        "stale-generation": {
          level: "stop",
          says: "eido's data is older than the last change you signed.",
          means: `${paused} This happens when an old copy was put back.`,
          fix: recover,
        },
        "unsigned-control-change": {
          level: "stop",
          says: "Something changed eido's rules without your signature.",
          means: paused,
          fix: recover,
        },
      },
    },
  ],
})
