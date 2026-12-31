import { defineFeature } from "../model"
import {
  googleClient,
  googleProject,
  refusedByGoogle,
  signInLasts,
} from "./google"
import { connection, openConnection, sync } from "./shared"

const lost = "No new Gmail reaches eido."
const signIn = openConnection("Sign in with Google", "gmail")

export const gmail = defineFeature({
  id: "gmail",
  title: "Gmail",
  group: "mail",
  tip: "eido signs in to Gmail through a Google project of your own, so no other company is in between.",
  steps: [
    {
      ...googleProject("gmail.googleapis.com"),
      done: { check: "gmail.client", codes: ["set"] },
      ticks: true,
    },
    {
      id: "client",
      version: 1,
      title: "Give eido the client ID from Google",
      tip: "The client ID is not a secret. eido asks for the secret when you sign in, and keeps it in its keychain.",
      action: googleClient,
      done: { check: "gmail.client", codes: ["set"] },
    },
    {
      id: "read",
      version: 1,
      title: "Sign in to read your Gmail",
      how: "Choose the read-only sign-in on the card, and leave the Gmail box ticked on Google's page.",
      opens: ["eido can read all your Gmail, on this Mac."],
      action: signIn,
      done: { check: "gmail.sign-in", codes: ["both", "no-writing"] },
    },
    {
      id: "write",
      version: 1,
      title: "Sign in to draft, send and archive",
      tip: "Google shows this as reading, writing and sending.",
      opens: [
        "eido can draft, label and archive in your Gmail by itself. It sends or deletes only when you approve it, or by the rules you signed.",
      ],
      action: signIn,
      done: { check: "gmail.sign-in", codes: ["both", "no-reading"] },
    },
  ],
  checks: [
    {
      id: "gmail.client",
      codes: {
        set: { level: "ok", says: "eido knows your Google project." },
        off: { level: "off", says: "No Google project is set." },
      },
    },
    {
      id: "gmail.sign-in",
      codes: {
        both: { level: "ok", says: "Both Gmail sign-ins are done." },
        none: { level: "off", says: "Nobody is signed in to Gmail." },
        "no-reading": {
          level: "warn",
          says: "The Gmail sign-in for reading is missing.",
          means: lost,
          fix: signIn,
        },
        "no-writing": {
          level: "warn",
          says: "The Gmail sign-in for sending is missing.",
          means: "eido cannot draft, send or archive in Gmail.",
          fix: signIn,
        },
      },
    },
    connection({
      id: "gmail",
      name: "Gmail",
      lost,
      again: signIn,
      after: ["gmail.sign-in"],
      refused: refusedByGoogle(lost, signIn),
      // Gmail has two sign-ins, and Google can end one of them. eido then turns Gmail off.
      extra: {
        "reading-refused": {
          ...refusedByGoogle(lost, signIn),
          says: "Google ended the sign-in eido reads Gmail with.",
        },
        "writing-refused": {
          ...refusedByGoogle(lost, signIn),
          says: "Google ended the sign-in eido drafts and sends with.",
        },
      },
    }),
    { id: "gmail.sign-in-lasts", codes: signInLasts },
    sync({ id: "gmail", name: "Gmail", what: "emails" }),
  ],
})
