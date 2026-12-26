import { defineFeature } from "../model"

// Nothing to set up: only what core says about the search over everything it read.
export const search = defineFeature({
  id: "search",
  title: "Search",
  group: "start",
  needed: true,
  tip: "eido keeps what it read in a search of its own on this Mac. Every answer comes from there.",
  steps: [],
  checks: [
    {
      id: "search.index",
      after: ["mac.processes"],
      codes: {
        ok: { level: "ok", says: "Everything eido read can be found." },
        behind: {
          level: "note",
          says: "eido is still going through what it read: {detail} to go.",
          means: "Answers may miss some of it until it is done.",
        },
        // The gate says this one, when core has not been heard from for a quarter of an hour.
        "not-reporting": {
          level: "warn",
          says: "The part of eido that reads your mail and files has gone quiet.",
          means: "eido cannot tell whether anything new comes in.",
          fix: {
            kind: "repair",
            label: "Restart the reader",
            repair: "restart-core",
          },
        },
        failing: {
          level: "warn",
          says: "eido cannot add what it reads to its search.",
          means: "Answers miss your newest mail, events and files.",
          fix: {
            kind: "repair",
            label: "Restart the reader",
            repair: "restart-core",
          },
        },
      },
    },
  ],
})
