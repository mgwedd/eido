import { defineFeature } from "../model"
import { guide } from "./shared"

// Nothing to set up: the record of what eido did is always on.
export const activity = defineFeature({
  id: "activity",
  title: "Activity record",
  group: "safety",
  needed: true,
  tip: "eido writes down everything it did and every approval you gave. Each line is tied to the one before, so a changed line shows.",
  steps: [],
  checks: [
    {
      id: "activity.chain",
      codes: {
        whole: { level: "ok", says: "The record of what eido did is whole." },
        broken: {
          level: "stop",
          says: "The record of what eido did was changed or is damaged.",
          means:
            "You cannot rely on it to show everything eido did. A backup from before still can.",
          fix: guide("How to restore a backup", "infra/backup-restore.md"),
        },
        "not-checked": {
          level: "note",
          says: "eido could not check its record of what it did just now.",
          means: "It checks again by itself.",
        },
      },
    },
  ],
})
