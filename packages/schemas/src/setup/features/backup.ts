import { defineFeature } from "../model"

const REPO = "/Volumes/EidoBackup/restic"

const runNow = {
  kind: "terminal",
  label: "Back up now",
  command: "launchctl kickstart gui/$(id -u)/com.eido.backup",
} as const

const passphrase = {
  kind: "terminal",
  label: "Choose a password",
  command: "security add-generic-password -s eido-backup -a restic -w",
} as const

const create = {
  kind: "terminal",
  label: "Create the backup",
  command: `RESTIC_REPOSITORY=${REPO} RESTIC_PASSWORD_COMMAND="security find-generic-password -s eido-backup -a restic -w" restic init`,
} as const

// macOS refuses to load a job that is loaded already, so an earlier one goes first.
const schedule = {
  kind: "terminal",
  label: "Back up every night",
  command: `p=~/Library/LaunchAgents/com.eido.backup.plist; d=gui/$(id -u); EIDO_BACKUP_REPO=${REPO} pnpm --silent --filter @eido/infra backup plist > $p && { launchctl bootout $d/com.eido.backup 2>/dev/null; sleep 2; launchctl bootstrap $d $p; } && launchctl kickstart $d/com.eido.backup`,
} as const

export const backup = defineFeature({
  id: "backup",
  title: "Backup",
  group: "safety",
  tip: "Every night eido copies what it knows to a drive of yours, encrypted. Passwords and sign-ins are not in it: you sign in again after a restore.",
  steps: [
    {
      id: "tool",
      version: 1,
      title: "Install the backup program",
      only: { platform: "darwin", plane: "single" },
      action: {
        kind: "terminal",
        label: "Install restic",
        command: "brew install restic",
      },
      done: {
        check: "backup.setup",
        codes: ["ready", "no-password", "no-repository", "no-schedule"],
      },
    },
    {
      id: "password",
      version: 1,
      title: "Choose a password for the backup",
      tip: "Keep a copy in your password manager. Without it, nobody can open the backup, you included.",
      only: { platform: "darwin", plane: "single" },
      action: passphrase,
      done: {
        check: "backup.setup",
        codes: ["ready", "no-repository", "no-schedule"],
      },
    },
    {
      id: "create",
      version: 1,
      title: "Connect a drive named EidoBackup",
      tip: "Name it exactly that in Disk Utility, then run the command. It makes an empty, encrypted backup on it.",
      only: { platform: "darwin", plane: "single" },
      action: create,
      done: { check: "backup.setup", codes: ["ready", "no-schedule"] },
    },
    {
      id: "nightly",
      version: 1,
      title: "Back up every night",
      tip: "It runs at 3:15, or when the Mac next wakes, and once right now.",
      only: { platform: "darwin", plane: "single" },
      action: schedule,
      done: { check: "backup.setup", codes: ["ready"] },
    },
  ],
  checks: [
    {
      id: "backup.setup",
      codes: {
        ready: { level: "ok", says: "Backups are set up." },
        off: {
          level: "note",
          says: "Nothing backs up eido.",
          means:
            "If the Mac is lost or breaks, so is everything eido learned and did for you.",
          fix: {
            kind: "open",
            label: "Set up backups",
            thing: "setup",
            params: { feature: "backup" },
          },
        },
        "no-password": {
          level: "warn",
          says: "The backup has no password on this Mac yet.",
          means: "No backup runs without it.",
          fix: passphrase,
          unfinished: true,
        },
        "no-repository": {
          level: "warn",
          says: "There is no backup on the drive yet.",
          means: "The nightly backup has nowhere to go.",
          fix: create,
          unfinished: true,
        },
        "no-schedule": {
          level: "warn",
          says: "The backup is ready, but does not run by itself.",
          means: "Nothing is copied until it does.",
          fix: schedule,
          unfinished: true,
        },
      },
    },
    {
      id: "backup.drive",
      codes: {
        there: { level: "ok", says: "The backup drive is connected." },
        absent: {
          level: "note",
          says: "The backup drive is not connected.",
          means: "The next backup waits for it. Connect it before the night.",
        },
      },
    },
    {
      id: "backup.last",
      after: ["backup.setup"],
      codes: {
        fresh: { level: "ok", says: "The last backup is from {detail}." },
        never: {
          level: "warn",
          says: "Backups are set up, but none has finished yet.",
          means: "Connect the drive and run one now to see that it works.",
          fix: runNow,
        },
        old: {
          level: "warn",
          says: "The last backup is from {detail}.",
          means:
            "Everything since then is only on this Mac. Is the drive connected?",
          fix: runNow,
        },
      },
    },
  ],
})
