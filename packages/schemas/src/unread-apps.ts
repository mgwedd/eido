const APPS: Readonly<Record<string, string>> = {
  calendar_unread: "Calendar",
  reminders_unread: "Reminders",
  calendar_and_reminders_unread: "Calendar and Reminders",
}

/** The apps on the Mac that a proposal response's `reason` says could not be read, if it says that. */
export const unreadApps = (reason: string | undefined): string | undefined =>
  reason === undefined ? undefined : APPS[reason]
