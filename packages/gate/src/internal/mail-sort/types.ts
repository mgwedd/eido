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

export type SortSkip =
  "gone" | "moved" | "sender_changed" | "starred" | "refused"

export type SortOutcome =
  | { id: string; done: true; before: SortBefore }
  | { id: string; done: false; reason: SortSkip }

export interface MailSorter {
  readonly connector: string
  /** The most messages one call takes. */
  readonly chunk: number
  /** Makes the label and the folder a change names when the account has none. Safe to repeat. */
  prepare(change: MailSortChange): Promise<void>
  /**
   * Brings each message to what the change says and answers for every one of them. `journal` is
   * called once, before the first change, with the state of every message about to change. A
   * message already where the change would put it, and `claimed`, is done. It throws only when the
   * mailbox could not be reached or gave no clear answer; the caller then asks again, with the
   * journalled messages as `claimed`.
   */
  apply(
    items: readonly SortItem[],
    change: MailSortChange,
    journal: (before: ReadonlyMap<string, SortBefore>) => void
  ): Promise<SortOutcome[]>
  /**
   * Puts back what `before` says was changed, and nothing else. A message the owner has since
   * moved somewhere else is left there: `moved`. Safe to repeat.
   */
  undo(
    items: readonly { id: string; from: string; before: SortBefore }[],
    change: MailSortChange
  ): Promise<SortOutcome[]>
  /** Ends the session, when it keeps one open between calls. */
  close(): Promise<void>
}
