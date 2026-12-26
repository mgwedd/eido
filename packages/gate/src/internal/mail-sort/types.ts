import type { MailSortChange } from "@eido/schemas"

// What an `email.sort` needs from a mailbox. One sorter per connector knows how its server moves
// and labels mail; the runner (run.ts) knows approval, progress, restarts and undo, and nothing of
// IMAP or Gmail.

/** What one message was before eido changed it: all that Undo needs, and only what eido changed. */
export type SortBefore = {
  /** It was unread, and the change marked it read. */
  unread: boolean
  /** It did not have the label yet, and the change added it. */
  labelled: boolean
  /** It was in the inbox, and the change took it out. */
  left: boolean
  /**
   * Gmail, where a folder is a label too: it did not have the folder's label yet, and the change
   * added it. Undo takes that label off only when this says so.
   */
  filed?: boolean
}

export type SortItem = {
  id: string
  /** Lower case. A message under this id from another sender is not the approved one. */
  from: string
  uid?: number
  /** It was starred when the owner saw the list, so its star is no reason to leave it alone. */
  starred?: boolean
  /**
   * Set when an earlier try was cut off after it was journalled: the change may have run. The
   * state to keep for Undo is this one, never the one read now.
   */
  claimed?: SortBefore
}

export type SortUndoItem = {
  id: string
  from: string
  before: SortBefore
  /**
   * An earlier try at this undo journalled it as about to be set aside, and did not say how that
   * ended. Only then may eido look for it where it sets messages aside, and finish.
   */
  aside?: boolean
}

export type SortSkip =
  "gone" | "moved" | "sender_changed" | "starred" | "refused"

export type SortOutcome =
  | { id: string; done: true; before: SortBefore }
  | { id: string; done: false; reason: SortSkip }

/**
 * The mailbox was reached, answered, and said no to what was asked. The runner looks at the
 * messages once more, then asks again in halves until it knows which ones are refused, and leaves
 * those in the inbox.
 */
export class MailSortRefused extends Error {
  override readonly name = "MailSortRefused"
  /**
   * The messages that had a part of the change made before the refusal and are still in the inbox,
   * with that part. Undo takes it off again. Empty when the mailbox changes a message all at once.
   */
  readonly partly: ReadonlyMap<string, SortBefore>
  // Plain field, not a parameter property: Node runs this file with type stripping only.
  constructor(
    message: string,
    partly: ReadonlyMap<string, SortBefore> = new Map()
  ) {
    super(message)
    this.partly = partly
  }
}

/**
 * The mailbox could not be reached, gave no clear answer or asked for a pause. The runner waits and
 * asks again for as long as it takes. Any other error is treated the same, so only a certain
 * refusal may be a `MailSortRefused`.
 */
export class MailSortUnreachable extends Error {
  override readonly name = "MailSortUnreachable"
  /** The pause the mailbox asked for. */
  readonly retryAfterMs: number
  // Plain field, not a parameter property: Node runs this file with type stripping only.
  constructor(message: string, retryAfterMs = 0) {
    super(message)
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Every call must settle, within the sorter's own time limits: the runner waits for it and never
 * starts a second one beside it.
 */
export interface MailSorter {
  readonly connector: string
  /** The most messages one call takes. */
  readonly chunk: number
  /**
   * Makes the label and the folder a change names when the account has none. Safe to repeat.
   * Called before the first `apply` of a group, again after a restart, and never for `undo`.
   */
  prepare(change: MailSortChange): Promise<void>
  /**
   * Brings each message to what the change says and answers for every one of them. `journal` is
   * called once, before the first change, with the state of every message about to change. A
   * message already where the change would put it, and `claimed`, is done. An error that `journal`
   * throws ends the call at once, with nothing changed. It throws `MailSortRefused` when the
   * mailbox said no, and anything else when it could not be reached or gave no clear answer; the
   * caller then asks again, with the journalled messages as `claimed`.
   */
  apply(
    items: readonly SortItem[],
    change: MailSortChange,
    journal: (before: ReadonlyMap<string, SortBefore>) => void
  ): Promise<SortOutcome[]>
  /**
   * Puts back what `before` says was changed, and nothing else. A message the owner has since
   * moved somewhere else is left there: `moved`. Safe to repeat: one that is already put back is
   * done. Proton takes the label off a message in the inbox in two steps, by way of Archive.
   * `journal` is called at most once, before the first change, with the ids of the messages about
   * to go that way; an error that it throws ends the call at once, with nothing changed. The caller
   * hands those in as `aside` when it asks again. Gmail has no such step and never calls it. It
   * throws as `apply` does.
   */
  undo(
    items: readonly SortUndoItem[],
    change: MailSortChange,
    journal: (aside: readonly string[]) => void
  ): Promise<SortOutcome[]>
  /**
   * Ends the session, when it keeps one open between calls; the next call opens a new one. Also
   * called while the gate stops, where it cuts a running call short.
   */
  close(): Promise<void>
}
