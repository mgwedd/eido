// Whether the texts core holds are those of the conversations the owner has open (ADR 0017). Core
// removes a closed conversation's texts only in a sync, and that can take a while: the reader may be
// away, or the connector off. So until a whole sync ran under the very choice the gate says is in
// force, nobody outside the Mac is given a text. The owner's own screens do not go by this.

export interface MessagesChoice {
  /** The choice in force, as the gate last said; undefined when it does not verify. */
  heard: (choice: string | undefined) => void
  /** The choice the last whole sync ran under; undefined while a later one is not whole. */
  synced: (choice: string | undefined) => void
  /** Whether the two are one. Before both are known they are not. */
  current: () => boolean
  /** Whether the texts are of this choice, whatever was heard since. */
  isOf: (choice: string) => boolean
}

/** `sync` runs when the choice in force becomes another one than the texts are of. */
export function createMessagesChoice(sync: () => void): MessagesChoice {
  let inForce: string | undefined
  let read: string | undefined
  return {
    heard(choice) {
      if (choice === inForce) return
      inForce = choice
      if (choice !== undefined && choice !== read) sync()
    },
    synced(choice) {
      read = choice
    },
    current: () => inForce !== undefined && inForce === read,
    isOf: (choice) => choice === read,
  }
}
