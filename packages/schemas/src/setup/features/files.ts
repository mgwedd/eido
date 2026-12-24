import { defineFeature } from "../model"
import { connection, sync } from "./shared"

const lost = "New and changed files on this Mac do not reach eido."

const choose = {
  kind: "open",
  label: "Choose folders",
  thing: "folders",
} as const

const installHelper = {
  kind: "terminal",
  label: "Install the helper",
  command:
    'pnpm install:file-helper "$HOME/Library/Application Support/eido-dev/file-helper"',
} as const

const turnOnReading = {
  kind: "setting",
  label: "Read my folders",
  settings: [{ key: "EIDO_FILES_SYNC", value: "1" }],
} as const

export const files = defineFeature({
  id: "files",
  title: "Files on this Mac",
  group: "files",
  tip: "eido sees only the folders you pick. A file it removes goes to a folder of eido's own, so you can get it back.",
  steps: [
    {
      id: "helper",
      version: 1,
      title: "Install the folder helper",
      tip: "It keeps eido inside the folders you pick. It is built on this Mac, with Rust, and prints two lines at the end. Put them in eido's settings file and restart eido.",
      action: installHelper,
      done: { check: "files.helper", codes: ["ready"] },
    },
    {
      id: "folders",
      version: 1,
      title: "Choose the folders eido may use",
      opens: [
        "eido can read everything in these folders.",
        "It can add, rename and move files there by itself. You can undo each, and it asks before it removes one.",
      ],
      action: choose,
      done: { check: "files.folders", codes: ["some", "moved"] },
    },
    {
      id: "reading",
      version: 1,
      title: "Let eido read them for its answers",
      tip: "eido goes through the folders every half hour.",
      opens: ["What is in your folders can turn up in answers and the brief."],
      action: turnOnReading,
      done: { check: "files.reading", codes: ["on"] },
    },
  ],
  checks: [
    {
      id: "files.helper",
      codes: {
        ready: { level: "ok", says: "The folder helper is installed." },
        missing: { level: "off", says: "The folder helper is not installed." },
        older: {
          level: "warn",
          says: "The folder helper is older than this eido, or has changed.",
          means:
            "eido does not use a helper it does not know, so it opens no file.",
          fix: { ...installHelper, label: "Update the helper" },
        },
        gone: {
          level: "warn",
          says: "The folder helper is no longer where it was installed.",
          means: "eido can open no file on this Mac.",
          fix: installHelper,
        },
      },
    },
    {
      id: "files.folders",
      after: ["vault.checkpoint"],
      codes: {
        some: { level: "ok", says: "eido may use {detail} of your folders." },
        none: { level: "off", says: "No folder is picked." },
        moved: {
          level: "warn",
          says: "A folder you picked was moved, renamed or replaced.",
          means: "eido does not follow it. Pick it again where it is now.",
          fix: choose,
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm which folders you picked.",
          means: "It uses none until you pick them again.",
          fix: choose,
        },
      },
    },
    {
      id: "files.reading",
      codes: {
        on: { level: "ok", says: "eido reads your folders." },
        off: { level: "off", says: "eido does not read folders." },
        "not-read": {
          level: "warn",
          says: "You picked folders, but eido was never told to read them.",
          means: "Nothing in them turns up in an answer.",
          fix: turnOnReading,
        },
      },
    },
    connection({
      id: "files",
      name: "your folders",
      lost,
      again: choose,
      after: ["files.helper"],
      refused: {
        level: "warn",
        says: "macOS does not let eido open one of your folders.",
        means: lost,
        fix: {
          kind: "mac",
          label: "Open Full Disk Access",
          pane: "full-disk-access",
          where: "node",
        },
      },
    }),
    sync({ id: "files", name: "your folders", what: "files" }),
  ],
})
