import type {
  CoreApiAppleTargets,
  CoreApiFileFolders,
  GateConnectorSettings,
} from "@eido/schemas"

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

const connector = (
  name: string,
  accountEmail?: string,
  enabled = true
): GateConnectorSettings["connectors"][number] => ({
  name,
  enabled,
  pinnedAt: "2026-10-01T09:00:00.000Z",
  scopes: [],
  health: "healthy",
  consecutiveFailures: 0,
  manifestHash: "ab".repeat(32),
  ...(accountEmail === undefined ? {} : { accountEmail }),
})

export const GMAIL_ACCOUNT = connector("gmail", "owner@Example.invalid")
export const PROTON_ACCOUNT = connector(
  "proton-mail",
  "owner@proton.example.invalid"
)
/** On, with an address, but nothing eido sends mail from. */
export const DRIVE_ACCOUNT = connector("drive", "owner@example.invalid")
export const GMAIL_OFF = connector("gmail", "owner@example.invalid", false)
export const PROTON_NAMELESS = connector("proton-mail")

export const EMAIL_PAYLOAD = JSON.stringify({
  kind: "email.send",
  connector: "gmail",
  from: "owner@example.invalid",
  args: { to: ["a@example.invalid"], subject: "Quote", body: "Hello" },
})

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
