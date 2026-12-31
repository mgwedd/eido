import { defineFeature } from "../model"
import { keepOpen } from "./vault"

const without = "You can still clean a text and copy it, without a way back."

// The text cleaner needs no setup: it works from the first start. What can go wrong is the way
// back, which it keeps on this Mac, because a clean text can still be copied without one.
export const clean = defineFeature({
  id: "clean",
  title: "Clean a text",
  group: "safety",
  tip: "Swaps names, amounts and other private details in a text for stand-ins before you share it, and puts them back into the answer.",
  steps: [],
  checks: [
    {
      id: "clean.saved",
      after: ["vault.keychain", "vault.checkpoint"],
      codes: {
        ready: { level: "ok", says: "Cleaned texts can be brought back." },
        off: {
          level: "off",
          says: "This eido keeps no way back for cleaned texts.",
        },
        locked: {
          level: "warn",
          says: "eido's keychain is locked, so cleaned texts can't be kept or brought back.",
          means: without,
          fix: keepOpen,
        },
        "no-key": {
          level: "warn",
          says: "The key to your saved texts is no longer in eido's keychain.",
          means:
            "Those texts can't be brought back, and no new one can be kept until they are deleted.",
          fix: { kind: "open", label: "Delete them", thing: "clean" },
        },
        "not-readable": {
          level: "warn",
          says: "eido can't open its file of saved texts.",
          means: `${without} A newer eido may have written the file.`,
          fix: { kind: "open", label: "Look for an update", thing: "update" },
        },
        full: {
          level: "note",
          says: "You have a hundred saved texts, the most eido keeps.",
          means: "To keep another, delete one or wait until one runs out.",
          fix: { kind: "open", label: "Delete some", thing: "clean" },
        },
      },
    },
  ],
})
