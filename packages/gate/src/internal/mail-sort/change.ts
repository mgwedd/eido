import type { MailSortChange } from "@eido/schemas"

// What a label or folder may be called. The name goes to the owner's mailbox as it is, so it may
// not be one that a mail service gives a meaning of its own: "Trash" as a folder would be a delete.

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

/** Names a service keeps for itself by how they start: Bridge's own mailbox and Gmail's system labels. */
const RESERVED_START =
  /^(recovered messages|category_|\[gmail\]|\[google mail\]|\[imap\])/

/**
 * Control, format (zero-width, direction) and line separator characters, lone surrogates, and what
 * a screen shows as nothing: fillers, joiners, variation selectors and the empty Braille pattern.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u

/** Why the owner would not see a name as it is; undefined when they would. */
export function unseenProblem(name: string): string | undefined {
  if (name.trim() !== name || name === "") return "has space around it"
  return HIDDEN.test(name) ? "has a character that cannot be seen" : undefined
}

function nameProblem(name: string): string | undefined {
  const unseen = unseenProblem(name)
  if (unseen !== undefined) return unseen
  if (name.includes("/")) return "has a slash"
  // Full-width letters, doubled spaces and capitals would otherwise pass as another name.
  const plain = name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
  return RESERVED.has(plain) || RESERVED_START.test(plain)
    ? "is a name the mail service keeps for itself"
    : undefined
}

/** Why a change cannot be asked for, naming the field; undefined when it can. */
export function changeProblem(change: MailSortChange): string | undefined {
  if ((change.to === "folder") !== (change.folder !== undefined))
    return "folder: belongs with to: folder, and only there"
  for (const [field, name] of [
    ["folder", change.folder],
    ["label", change.label],
  ] as const) {
    const problem = name === undefined ? undefined : nameProblem(name)
    if (problem !== undefined) return `${field}: ${problem}`
  }
  return change.to === "stay" && change.label === undefined && !change.read
    ? "to: the change does nothing"
    : undefined
}
