import type {
  CoreApiCatchUp,
  CoreApiCatchUpClearRequest,
  CoreApiCatchUpClearResponse,
  CoreApiCatchUpGroup,
  CoreApiCatchUpMessages,
  CoreApiCatchUpSender,
  CoreApiCatchUpUpdate,
  CoreApiError,
} from "@eido/schemas"

export type GroupKind = CoreApiCatchUpGroup["kind"]
export type Why = CoreApiCatchUpSender["why"]

/** What bulk mail is sorted into. The only groups a rule, a label habit or the model clears. */
export const CATEGORIES = [
  "newsletters",
  "notices",
  "receipts",
  "accounts",
  "travel",
  "events",
  "social",
  "shopping",
] as const satisfies readonly GroupKind[]
export type Category = (typeof CATEGORIES)[number]

export const isCategory = (value: unknown): value is Category =>
  CATEGORIES.some((category) => category === value)

/** How two names compare: a mailbox and the gate take them as one whatever their capitals. */
export const plainName = (name: string): string =>
  name.normalize("NFC").toLowerCase()

/** The owner keeps these senders in the inbox. */
export const KEPT = "kept"
/** Mail the gate could not name for sure, so no batch may hold it. */
export const STUCK = "stuck"

/** One message in the inbox, as the mailbox listed it. */
export interface InboxEntry {
  /** The UID, or the place in Gmail's list. */
  seq: number
  /** What the gate knows the message by; null when it has no such id. */
  id: string | null
  /** The `documents.source_ref` it is indexed under. */
  ref: string
  threadId: string | null
  /** In lower case; empty when it is not known. */
  sender: string
  date: string | null
  unread: boolean
  starred: boolean
}

/** One message in one of the owner's own labels or folders. */
export interface FiledEntry {
  kind: "label" | "folder"
  name: string
  id: string
  sender: string
}

export interface OwnMailboxes {
  names: { kind: "label" | "folder"; name: string }[]
  filed: FiledEntry[]
}

export interface InboxListing {
  /** Proton: what the UIDs belong to. Null for Gmail. */
  uidValidity: string | null
  entries: InboxEntry[]
}

export type CatchUpSource = "gmail" | "proton"

/** One mail account whose inbox can be read and cleared. */
export interface CatchUpAccount {
  source: CatchUpSource
  /** The address, in the lower-case form of `mail_message_mailboxes.mailbox_id`. */
  id: string
  /** The gate's name for the connector. */
  connector: string
  readInbox: (
    onProgress: (read: number) => void,
    signal: AbortSignal
  ) => Promise<InboxListing>
  /**
   * The owner's labels and folders and who the newest mail in each is from. `known` gives the
   * sender of a message already looked up, by its id.
   */
  readOwnMailboxes: (
    known: (id: string) => string | undefined,
    signal: AbortSignal
  ) => Promise<OwnMailboxes>
  /** Indexes inbox mail the ordinary sync left out. Absent when that sync reads every message. */
  index?: (
    refs: readonly string[],
    onProgress: (done: number) => void,
    signal: AbortSignal
  ) => Promise<void>
}

type Refusal = {
  ok: false
  code: CoreApiError["error"]["code"]
  message: string
  fields?: { field: string; message: string }[]
}
export type Outcome<T> = { ok: true; body: T } | Refusal

export const invalid = (field: string, message: string): Refusal => ({
  ok: false,
  code: "invalid",
  message: "invalid input",
  fields: [{ field, message }],
})

/**
 * One kind of thing the owner catches up with. Mail is the first; the routes know only this, so
 * texts can become a second without a change to them. Replies that wait are not an area: the
 * obligations already list those of mail and texts together.
 */
export interface CatchUpArea {
  view: () => Promise<Omit<CoreApiCatchUp, "replies">>
  /** Starts reading everything again, or joins the read that is going on. */
  read: () => void
  members: (
    groupId: string,
    page: { sender: string | null; offset: number }
  ) => CoreApiCatchUpMessages | undefined
  update: (change: CoreApiCatchUpUpdate) => Promise<Outcome<null>>
  clear: (
    request: CoreApiCatchUpClearRequest
  ) => Promise<Outcome<CoreApiCatchUpClearResponse>>
}
