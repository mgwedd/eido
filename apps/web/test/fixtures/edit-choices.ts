import type { CoreApiAppleTargets, CoreApiFileFolders } from "@eido/schemas"

/** Synthetic Apple targets for the edit form's Calendar and List pickers. */
export const APPLE_TARGETS: CoreApiAppleTargets = {
  calendars: [
    { id: "cal-home", title: "Home" },
    { id: "cal-work", title: "Work" },
  ],
  reminderLists: [
    { id: "list-errands", title: "Errands" },
    { id: "list-reading", title: "Reading" },
  ],
}

/** Synthetic folders of the approved root "notes" for the Folder picker. */
export const FILE_FOLDERS: CoreApiFileFolders = {
  folders: ["archive", "archive/2026", "projects"],
  truncated: false,
}

export const EVENT_PAYLOAD = JSON.stringify({
  kind: "apple.event_create",
  args: {
    title: "Dentist",
    start: "2026-11-01T14:00:00Z",
    end: "2026-11-01T15:00:00Z",
    allDay: false,
    calendarId: "cal-home",
  },
})

export const REMINDER_PAYLOAD = JSON.stringify({
  kind: "apple.reminder_create",
  args: { title: "Buy stamps", listId: "list-errands" },
})

export const MOVE_PAYLOAD = JSON.stringify({
  kind: "file.move",
  args: { root: "notes", path: "inbox/a.txt", toPath: "projects/a.txt" },
})
