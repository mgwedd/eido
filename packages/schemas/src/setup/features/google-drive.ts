import { defineFeature } from "../model"
import {
  googleClient,
  googleProject,
  refusedByGoogle,
  signInLasts,
} from "./google"
import { CONNECTED, connection, openConnection, sync } from "./shared"

const lost = "New and changed files in Google Drive do not reach eido."
// The gate's name for it is `drive`.
const signIn = openConnection("Sign in with Google", "drive")

export const googleDrive = defineFeature({
  id: "google-drive",
  title: "Google Drive",
  group: "files",
  tip: "eido reads the text of your Drive files so you can ask about them. It can change nothing there.",
  steps: [
    {
      ...googleProject("drive.googleapis.com"),
      title: "Turn on Drive in your Google project",
      tip: "Use the project you made for Gmail. Without one, make it here, with a client of the type Web application.",
      done: { check: "google-drive.connection", codes: CONNECTED },
      ticks: true,
    },
    {
      id: "client",
      version: 1,
      title: "Give eido the client ID from Google",
      tip: "If Gmail is set up, this is done already.",
      action: googleClient,
      done: { check: "google-drive.client", codes: ["set"] },
    },
    {
      id: "sign-in",
      version: 1,
      title: "Sign in to Google Drive",
      tip: "Leave the Drive box ticked on Google's page.",
      opens: ["eido can read every file in your Google Drive, on this Mac."],
      action: signIn,
      done: { check: "google-drive.connection", codes: CONNECTED },
    },
  ],
  checks: [
    {
      id: "google-drive.client",
      codes: {
        set: { level: "ok", says: "eido knows your Google project." },
        off: { level: "off", says: "No Google project is set." },
      },
    },
    connection({
      id: "google-drive",
      name: "Google Drive",
      lost,
      again: signIn,
      refused: refusedByGoogle(lost, signIn),
    }),
    { id: "google-drive.sign-in-lasts", codes: signInLasts },
    sync({ id: "google-drive", name: "Google Drive", what: "files" }),
  ],
})
