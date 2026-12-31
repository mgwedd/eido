import { defineFeature } from "../model"

// Routines need no setup: the morning brief is there from the start, and the owner makes the rest.
// What can go wrong is the gate's list of them, and no answer here says anything in it.
export const routines = defineFeature({
  id: "routines",
  title: "Routines",
  group: "todos",
  tip: "What eido does again and again for you, such as the morning brief.",
  steps: [],
  checks: [
    {
      id: "routines.list",
      after: ["vault.checkpoint"],
      codes: {
        ready: { level: "ok", says: "Your routines can be read." },
        unverified: {
          level: "warn",
          says: "eido can't verify your list of routines.",
          means:
            "Only the morning brief shows, and what your routines would change waits until you save the list again.",
          fix: { kind: "open", label: "Open Routines", thing: "routines" },
        },
      },
    },
  ],
})
