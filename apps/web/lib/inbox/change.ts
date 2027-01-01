// The change of a group as the owner edits it, and the names a label or folder may have.
import { hasHidden, plainName, type MailSortChange } from "@eido/schemas"

/** What a group gets when it is switched on and its change does nothing yet. */
export const DEFAULT_CHANGE: MailSortChange = { to: "archive", read: true }

/** The same change without fields that say nothing, so two of them can be compared. */
export const tidy = (change: MailSortChange): MailSortChange => ({
  to: change.to,
  ...(change.to === "folder" && change.folder !== undefined
    ? { folder: change.folder }
    : {}),
  ...(change.label === undefined ? {} : { label: change.label }),
  read: change.read,
})

export const sameChange = (a: MailSortChange, b: MailSortChange): boolean =>
  JSON.stringify(tidy(a)) === JSON.stringify(tidy(b))

export const withPlace = (
  change: MailSortChange,
  to: "stay" | "archive"
): MailSortChange => tidy({ ...change, to })

export const withFolder = (
  change: MailSortChange,
  folder: string
): MailSortChange => tidy({ ...change, to: "folder", folder })

/** `undefined` takes the label off. */
export const withLabel = (
  { to, folder, read }: MailSortChange,
  label: string | undefined
): MailSortChange =>
  tidy({
    to,
    read,
    ...(folder === undefined ? {} : { folder }),
    ...(label === undefined ? {} : { label }),
  })

/** Mailboxes both services keep for themselves. The gate refuses these names too. */
const RESERVED = new Set([
  "inbox",
  "archive",
  "all mail",
  "all drafts",
  "all sent",
  "drafts",
  "sent",
  "spam",
  "junk",
  "trash",
  "bin",
  "starred",
  "snoozed",
  "scheduled",
  "important",
  "unread",
  "chats",
  "folders",
  "labels",
])

const NAME_MAX = 100

/** Why a new label or folder cannot have this name, or undefined when it can. */
export function nameProblem(name: string): string | undefined {
  const text = name.trim()
  if (text === "") return "Type a name"
  if (text.length > NAME_MAX) return "Use a shorter name"
  if (text.includes("/")) return "Leave out the /"
  if (hasHidden(text)) return "Use letters and numbers"
  if (RESERVED.has(plainName(text))) return "That name is taken by your mail"
  return undefined
}
