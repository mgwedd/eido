import { MailSortRefused } from "./types"

/**
 * The label or folder a change names could not be made: the account's plan has no room for another,
 * or the name is taken or not allowed. `prepare` throws it, so no message was changed.
 */
export class MailSortNoLabel extends MailSortRefused {
  /** The name that was refused. The owner's own words: show it, never log it. */
  readonly label: string
  readonly what: "label" | "folder"
  constructor(what: "label" | "folder", label: string) {
    super(`the mailbox did not make the ${what}`)
    this.label = label
    this.what = what
  }
}
