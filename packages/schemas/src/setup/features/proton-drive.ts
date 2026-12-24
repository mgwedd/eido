import { defineFeature } from "../model"
import { sync } from "./shared"

const open = {
  kind: "open",
  label: "Open Proton Drive",
  thing: "drive",
} as const

const lost = "New and changed files in it do not reach eido."

export const protonDrive = defineFeature({
  id: "proton-drive",
  title: "Proton Drive",
  group: "files",
  tip: "eido opens only folders you share with it by link. It does not sign in to your Proton account, and it can change nothing.",
  steps: [
    {
      id: "share",
      version: 1,
      title: "Share a folder in Proton Drive",
      tip: "Make a link that lets people view, not edit. eido turns down a link that can edit.",
      opens: [
        "Whoever has the link can open the folder, so give it a password or keep the link to yourself.",
      ],
      action: {
        kind: "link",
        label: "Open Proton Drive",
        url: "https://drive.proton.me",
      },
      done: { check: "proton-drive.folders", codes: ["some", "no-link"] },
      ticks: true,
    },
    {
      id: "add",
      version: 1,
      title: "Give eido the link",
      opens: ["eido can read every file in that folder and the ones in it."],
      action: { ...open, label: "Add a folder" },
      done: { check: "proton-drive.folders", codes: ["some", "no-link"] },
    },
  ],
  checks: [
    {
      id: "proton-drive.folders",
      after: ["vault.checkpoint"],
      codes: {
        some: {
          level: "ok",
          says: "Proton Drive folders eido may read: {detail}.",
        },
        none: { level: "off", says: "No Proton Drive folder is added." },
        "no-link": {
          level: "warn",
          says: "eido no longer has the link of a folder you added.",
          means: `${lost} Paste the link once more.`,
          fix: open,
        },
        unsigned: {
          level: "warn",
          says: "eido cannot confirm which Proton Drive folders you added.",
          means: "It reads none until you sign the list again.",
          fix: open,
        },
      },
    },
    {
      // What the gate's reader met on its last read (DriveFailure).
      id: "proton-drive.links",
      codes: {
        open: { level: "ok", says: "eido can open your Proton Drive folders." },
        partly: {
          level: "note",
          says: "eido cannot open everything in a Proton Drive folder.",
          means:
            "Some files are too large, or the folder holds more than eido reads.",
        },
        refused: {
          level: "warn",
          says: "Proton no longer opens the link of a folder.",
          means: `The link ended, was removed or has a new password. ${lost}`,
          fix: { ...open, label: "Add a new link" },
        },
        "can-edit": {
          level: "warn",
          says: "The link of a folder now lets people change it.",
          means:
            "eido does not use such a link. Set it to view only at Proton.",
          fix: open,
        },
        "not-a-folder": {
          level: "warn",
          says: "One of the links does not lead to a folder.",
          means: "eido reads shared folders, not single files.",
          fix: open,
        },
        slowed: {
          level: "note",
          says: "Proton Drive asked eido to slow down.",
          means: "eido waits a little and goes on by itself.",
        },
        "not-answering": {
          level: "note",
          says: "Proton Drive is not answering.",
          means: "eido tries again by itself.",
        },
        stopped: {
          level: "warn",
          says: "The part of eido that opens Proton Drive keeps stopping.",
          means: lost,
          fix: open,
        },
      },
    },
    sync({
      id: "proton-drive",
      name: "Proton Drive",
      what: "files",
      reached: ["proton-drive.folders", "proton-drive.links"],
    }),
  ],
})
