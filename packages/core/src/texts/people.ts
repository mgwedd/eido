import type { DatabaseSync } from "node:sqlite"
import { containsAddress } from "@eido/gate"
import type { GateMessagesPeople } from "@eido/schemas"

// Who is in each open conversation, with the names the owner's contacts give them. A name is only a
// label beside a handle: anyone who sends a contact card can word one, so no recipient, thread or
// permission is ever decided by it.

const MAX_NAME = 100
/** Seven digits, whatever separates them, read as a phone number and not as a name. */
const PHONE = /(?:\p{Nd}[\s().+/-]*){7}/u
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu
const HIDDEN = /\p{C}/gu

export interface Person {
  handle: string
  name: string | null
}

export interface ChatPeople {
  group: boolean
  /** The group's own name. */
  title: string | null
  service: string
  people: Person[]
}

/** A name as it may be shown, or null for one that is empty or reads as an address or a number. */
export function cleanName(raw: string | null): string | null {
  if (raw === null) return null
  const name = [
    ...raw.normalize("NFKC").replace(BREAKS, " ").replace(HIDDEN, "").trim(),
  ]
    .slice(0, MAX_NAME)
    .join("")
    .trim()
  return name === "" || containsAddress(name) || PHONE.test(name) ? null : name
}

/** How a person is shown where there is one line for both: the handle always stays readable. */
export const shownAs = (handle: string, name: string | null): string =>
  name === null ? handle : `${name} (${handle})`

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

/** Reads who is in a conversation; undefined while the gate has not said. */
export function peopleReader(
  db: DatabaseSync
): (chat: string) => ChatPeople | undefined {
  const chats = db.prepare(
    "SELECT is_group, title, service FROM message_chats WHERE chat = ? AND is_group IS NOT NULL"
  )
  const people = db.prepare(
    "SELECT handle, name FROM message_people WHERE chat = ? ORDER BY position"
  )
  return (chat) => {
    const row = chats.get(chat)
    if (row === undefined) return undefined
    return {
      group: row["is_group"] === 1,
      title: text(row["title"]),
      service: String(row["service"]),
      people: people.all(chat).map((person) => ({
        handle: String(person["handle"]),
        name: text(person["name"]),
      })),
    }
  }
}

/** The open conversations whose people the gate has not named yet. */
export const unnamedChats = (db: DatabaseSync): string[] =>
  db
    .prepare("SELECT chat FROM message_chats WHERE is_group IS NULL")
    .all()
    .map((row) => String(row["chat"]))

/**
 * Stores who is in the open conversations and returns how many changed. One the list leaves out
 * keeps what it had, and one that is not open is not stored. While the gate cannot read the
 * contacts, a person keeps the name they had.
 */
export function storePeople(
  db: DatabaseSync,
  { names, people: entries }: GateMessagesPeople
): number {
  const known = peopleReader(db)
  const update = db.prepare(
    "UPDATE message_chats SET is_group = ?, title = ?, service = ? WHERE chat = ?"
  )
  const drop = db.prepare("DELETE FROM message_people WHERE chat = ?")
  const add = db.prepare(
    "INSERT INTO message_people (chat, position, handle, name) VALUES (?, ?, ?, ?)"
  )
  let changed = 0
  db.exec("BEGIN")
  try {
    for (const entry of entries) {
      const before = known(entry.conversation)
      const next: ChatPeople = {
        group: entry.group,
        title: cleanName(entry.title),
        service: entry.service,
        people: entry.participants.map(({ handle, name }) => ({
          handle,
          name:
            names === "known"
              ? cleanName(name)
              : (before?.people.find((person) => person.handle === handle)
                  ?.name ?? null),
        })),
      }
      if (JSON.stringify(before) === JSON.stringify(next)) continue
      const { changes } = update.run(
        next.group ? 1 : 0,
        next.title,
        next.service,
        entry.conversation
      )
      if (Number(changes) === 0) continue
      drop.run(entry.conversation)
      for (const [position, { handle, name }] of next.people.entries())
        add.run(entry.conversation, position, handle, name)
      changed++
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  return changed
}
