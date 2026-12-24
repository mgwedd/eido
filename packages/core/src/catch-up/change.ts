import { hasHidden } from "@eido/schemas"
import type { MailSortChange } from "@eido/schemas"
import { isCategory } from "./types"
import type { GroupKind } from "./types"

// What clearing does to a group. The gate holds the same rules and decides; here they give the owner
// an answer at the field instead of a refusal at the end.

const MAX_LABEL = 100
/** Mailboxes a mail service gives a meaning of its own, so no label or folder may take their name. */
const RESERVED: ReadonlySet<string> = new Set([
  "all",
  "all drafts",
  "all mail",
  "all sent",
  "almost all mail",
  "archive",
  "archived",
  "bin",
  "chat",
  "chats",
  "deleted",
  "deleted items",
  "deleted messages",
  "draft",
  "drafts",
  "flagged",
  "folders",
  "important",
  "inbox",
  "junk",
  "junk e-mail",
  "junk email",
  "labels",
  "outbox",
  "scheduled",
  "sent",
  "sent items",
  "sent mail",
  "sent messages",
  "snoozed",
  "spam",
  "starred",
  "trash",
  "unread",
])
const RESERVED_START =
  /^(?:recovered messages|category_|\[gmail\]|\[google mail\]|\[imap\])/

/** Whether a label or folder of this name can be named in a change. A nested one cannot. */
export function isUsableName(name: string): boolean {
  const plain = name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
  return (
    plain !== "" &&
    name === name.trim() &&
    name.length <= MAX_LABEL &&
    !name.includes("/") &&
    !hasHidden(name) &&
    !RESERVED.has(plain) &&
    !RESERVED_START.test(plain)
  )
}

/** What is wrong with a change, by field; null when it can be proposed. */
export function changeProblem(
  change: MailSortChange
): { field: string; message: string } | null {
  if ((change.to === "folder") !== (change.folder !== undefined))
    return {
      field: "folder",
      message:
        change.to === "folder" ? "name the folder" : "only with to: folder",
    }
  for (const field of ["folder", "label"] as const)
    if (change[field] !== undefined && !isUsableName(change[field]))
      return { field, message: "cannot be used as a name" }
  if (change.to === "stay" && change.label === undefined && !change.read)
    return { field: "to", message: "changes nothing" }
  return null
}

export const sameChange = (a: MailSortChange, b: MailSortChange): boolean =>
  a.to === b.to &&
  a.read === b.read &&
  a.folder === b.folder &&
  a.label === b.label

/** Mail of these kinds is looked for again, so it gets a label. The rest is only archived. */
const LABELLED: ReadonlySet<GroupKind> = new Set([
  "newsletters",
  "receipts",
  "accounts",
  "travel",
])

/** The change a group starts with. `own` is the label or folder of a group made from one. */
export function defaultChange(
  kind: GroupKind,
  name: string,
  fallback: string,
  own?: { kind: "label" | "folder"; name: string }
): MailSortChange {
  if (own?.kind === "folder")
    return { to: "folder", folder: own.name, read: true }
  if (own !== undefined) return { to: "archive", label: own.name, read: true }
  if (LABELLED.has(kind))
    return {
      to: "archive",
      label: isUsableName(name) ? name : fallback,
      read: true,
    }
  // A group that starts off holds mail nobody may have looked at, so it stays unread when cleared.
  return { to: "archive", read: isCategory(kind) }
}
