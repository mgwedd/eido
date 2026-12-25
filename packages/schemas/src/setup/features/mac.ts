import { defineFeature } from "../model"
import { guide, makeRoom } from "./shared"

const start = {
  kind: "terminal",
  label: "Start eido",
  command: "pnpm stack:prod --background",
} as const

const startAgain = {
  kind: "repair",
  label: "Start it again",
  repair: "start-again",
} as const

const startAtLogin = {
  kind: "terminal",
  label: "Start eido at login",
  command: "pnpm stack:install",
} as const

const reinstall = {
  kind: "terminal",
  label: "Install eido's parts again",
  command: "pnpm stack:update",
} as const

const checkSettings = {
  kind: "terminal",
  label: "Put the settings right",
  command: "pnpm stack:setup",
} as const

const mendSettings = {
  kind: "repair",
  label: "Put them back",
  repair: "mend-settings",
} as const

const turnOnFileVault = {
  kind: "mac",
  label: "Open FileVault settings",
  pane: "filevault",
  where: "FileVault",
} as const

export const mac = defineFeature({
  id: "mac",
  title: "This Mac",
  group: "start",
  needed: true,
  tip: "eido runs on this Mac and keeps everything it knows here. The Mac has to be awake for eido to work.",
  steps: [
    {
      id: "file-vault",
      version: 1,
      title: "Turn on FileVault",
      tip: "FileVault encrypts the Mac's disk, so nobody who takes the Mac can read what eido keeps on it.",
      only: { platform: "darwin" },
      action: turnOnFileVault,
      done: { check: "mac.filevault", codes: ["on", "turning-on"] },
    },
    {
      id: "start-at-login",
      version: 1,
      title: "Start eido when you log in",
      tip: "eido then comes back by itself after a restart, and starts again if a part of it stops.",
      only: { platform: "darwin" },
      action: startAtLogin,
      done: { check: "mac.login-agent", codes: ["on"] },
    },
  ],
  checks: [
    {
      id: "mac.node",
      codes: {
        ok: { level: "ok", says: "Node is new enough." },
        old: {
          level: "stop",
          says: "Node, the program that runs eido, is too old on this Mac.",
          means: "eido cannot start or update. It needs version {detail}.",
          fix: {
            kind: "terminal",
            label: "Update Node",
            command: "brew upgrade node || brew install node",
          },
        },
        unknown: {
          level: "warn",
          says: "eido cannot tell which version of Node this Mac has.",
          means: "It may not start or update.",
          fix: {
            kind: "link",
            label: "Get Node",
            url: "https://nodejs.org/en/download",
          },
        },
      },
    },
    {
      id: "mac.parts",
      codes: {
        ok: { level: "ok", says: "All of eido's own parts are installed." },
        missing: {
          level: "stop",
          says: "Some of eido's own parts are not installed.",
          means: "eido cannot start.",
          fix: reinstall,
        },
        "out-of-date": {
          level: "warn",
          says: "Some of eido's own parts are older than eido itself.",
          means: "A part of eido may not start.",
          fix: reinstall,
        },
      },
    },
    {
      id: "mac.settings",
      codes: {
        ok: { level: "ok", says: "eido's settings are fine." },
        // eido runs, so this must not hide a part that has stopped since.
        "put-back": {
          level: "note",
          says: "eido did not start with the last setting you saved, so it put the old one back.",
          means:
            "Everything works as before. Check what you typed and save it again.",
          fix: { kind: "open", label: "Open the setup", thing: "setup" },
        },
        "open-to-others": {
          level: "stop",
          says: "Other accounts on this Mac can read eido's settings.",
          means: "eido cannot start again until only you can.",
          fix: { ...mendSettings, label: "Make them yours alone" },
        },
        mendable: {
          level: "stop",
          says: "eido cannot read all of its settings.",
          means:
            "Damaged: {detail}. eido cannot start again like this. It can put back what is damaged as it was when it last started, and keeps a copy of the file.",
          fix: mendSettings,
        },
        damaged: {
          level: "stop",
          says: "eido cannot read all of its settings.",
          means:
            "Damaged: {detail}. eido cannot start again like this, so that no limit you set is lost. The command says where to look and what to do.",
          fix: checkSettings,
        },
        invalid: {
          level: "stop",
          says: "Two of eido's settings do not fit together, or one was given in Terminal and cannot be used.",
          means: "eido cannot start again like this. The command says which.",
          fix: { ...checkSettings, label: "See which one" },
        },
        "not-checked": {
          level: "note",
          says: "eido cannot check here who else can read its settings.",
        },
      },
    },
    {
      id: "mac.volume",
      codes: {
        ok: { level: "ok", says: "eido's data is on a safe disk." },
        unsafe: {
          level: "stop",
          says: "eido's data is on a disk that does not keep files private.",
          means:
            "eido does not read or change files from there. Its data belongs on the Mac's own disk.",
          fix: guide("How to move it", "docs/reference/settings.md"),
        },
      },
    },
    {
      id: "mac.ports",
      codes: {
        ok: { level: "ok", says: "Nothing else uses eido's ports." },
        taken: {
          level: "stop",
          says: "Another program uses a port that eido needs: {detail}.",
          means: "Close that program, then start eido.",
          fix: start,
        },
        exposed: {
          level: "stop",
          says: "A part of eido can be reached from your network: {detail}.",
          means:
            "Every part should answer only on this Mac. Restarting eido closes it.",
          fix: {
            kind: "terminal",
            label: "Restart eido",
            command: "pnpm stack:stop && pnpm stack:prod --background",
          },
        },
      },
    },
    {
      id: "mac.processes",
      // Not the settings: eido runs on with damaged ones, so they do not say that a part is down.
      after: [
        "mac.node",
        "mac.parts",
        "mac.volume",
        "mac.ports",
        "vault.keychain",
      ],
      codes: {
        running: { level: "ok", says: "eido is running." },
        stopped: {
          level: "stop",
          says: "eido is stopped.",
          means: "It was stopped on purpose and waits for you to start it.",
          fix: start,
        },
        "core-stopped": {
          level: "stop",
          says: "The part of eido that reads your mail and files has stopped.",
          means: "Nothing new comes in, and questions get no answer.",
          fix: {
            kind: "repair",
            label: "Start it again",
            repair: "start-core",
          },
        },
        "core-refuses": {
          level: "stop",
          says: "The part of eido that reads your mail and files cannot work with the part that keeps your keys.",
          means:
            "eido cannot check your sign-in, so it shows you nothing. Often one part is older than the other, and the command brings both to the newest version.",
          fix: reinstall,
        },
        // A minute or so, but until it is over eido does not work.
        restarting: {
          level: "stop",
          says: "A part of eido stopped by itself: {detail}.",
          means:
            "eido starts it again within two minutes. If this stays, start it yourself.",
          fix: startAgain,
        },
        down: {
          level: "stop",
          says: "eido is not running.",
          means: "It stopped by itself and does not stay up.",
          fix: startAgain,
        },
        crashed: {
          level: "stop",
          says: "A part of eido stopped and does not stay up: {detail}.",
          fix: startAgain,
        },
        "daemon-stopped": {
          level: "stop",
          says: "A part of eido that runs under an account of its own is down: {detail}.",
          means: "The guide says how to start it again.",
          fix: guide("How to start it", "infra/plane-split.md"),
        },
        "did-not-start": {
          level: "stop",
          says: "eido did not start the last time it tried.",
          means: "Starting it in Terminal shows what stopped it.",
          fix: start,
        },
      },
    },
    {
      id: "mac.login-agent",
      codes: {
        on: { level: "ok", says: "eido starts when you log in." },
        off: {
          level: "warn",
          says: "eido does not start when you log in.",
          means: "After a restart of the Mac it stays off until you start it.",
          fix: startAtLogin,
        },
        "not-loaded": {
          level: "warn",
          says: "eido starts at your next login, but nothing watches over it now.",
          means: "If a part of eido stops today, it stays stopped.",
          fix: startAtLogin,
        },
        "old-place": {
          level: "warn",
          says: "The Mac starts eido from an old place.",
          means: "After a login an older version could run.",
          fix: startAtLogin,
        },
        "not-here": {
          level: "note",
          says: "On this kind of computer eido does not start by itself.",
          means: "Start it again after each restart.",
          fix: start,
        },
      },
    },
    {
      id: "mac.disk",
      codes: {
        ok: { level: "ok", says: "There is enough room on the disk." },
        low: {
          level: "warn",
          says: "The Mac's disk is nearly full: {detail} left.",
          means:
            "Once it is full, eido cannot save anything or approve anything.",
          fix: makeRoom,
        },
        unknown: {
          level: "note",
          says: "eido cannot tell how much room is left on the disk.",
        },
      },
    },
    {
      id: "mac.filevault",
      codes: {
        on: { level: "ok", says: "FileVault is on." },
        "turning-on": {
          level: "note",
          says: "FileVault is still encrypting the disk.",
          means: "It goes on by itself while the Mac is plugged in.",
        },
        off: {
          level: "warn",
          says: "FileVault is off, so the Mac's disk is not encrypted.",
          means: "Whoever has the Mac could read what eido keeps on it.",
          fix: turnOnFileVault,
        },
        unknown: {
          level: "note",
          says: "eido cannot tell whether the disk is encrypted.",
        },
      },
    },
  ],
})
