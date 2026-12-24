// Gmail and Google Drive sign in through one Google project of the person's own, so they share the
// first steps and what goes wrong with a Google sign-in.
import type { CheckWords, SetupAction, SetupStep } from "../model"

const publish = {
  kind: "link",
  label: "Publish it at Google",
  url: "https://console.cloud.google.com/auth/audience",
} as const satisfies SetupAction

/** `api` is the page in Google's library that turns the service on for the project. */
export const googleProject = (api: string) =>
  ({
    id: "google-project",
    version: 1,
    title: "Make a Google project for eido",
    tip: "Turn the service on, then make a client of the type Web application. The connection's card has the address Google asks for. Publish the project, or Google signs eido out every week.",
    action: {
      kind: "link",
      label: "Open Google Cloud",
      url: `https://console.cloud.google.com/apis/library/${api}`,
    },
  }) as const satisfies SetupStep

export const googleClient = {
  kind: "setting",
  label: "Save",
  settings: [
    {
      key: "EIDO_GOOGLE_CLIENT_ID",
      ask: "Client ID from Google",
      hint: "ends in apps.googleusercontent.com",
    },
  ],
} as const satisfies SetupAction

export const refusedByGoogle = (
  lost: string,
  again: SetupAction
): CheckWords => ({
  level: "warn",
  says: "Google ended eido's sign-in.",
  means: `${lost} It happens after a password change, or every week while the Google project is in testing.`,
  fix: again,
})

export const signInLasts = {
  lasts: { level: "ok", says: "The Google sign-in has no end date." },
  "one-week": {
    level: "warn",
    says: "Google ends eido's sign-in every seven days.",
    means:
      "Your Google project is still in testing. Publish it, then sign in once more.",
    fix: publish,
  },
} as const satisfies Record<string, CheckWords>
