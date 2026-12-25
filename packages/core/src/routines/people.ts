import type { DatabaseSync } from "node:sqlite"
import { authorReader } from "../access/senders"
import { namedPeople } from "../index/counterparty"
import { soundex, tokenize } from "../index/text"
import { parseAddress } from "../propose/draft-recipients"

// Whose address a name in the owner's sentence stands for (ADR 0026). Anyone can call themselves
// anything in a mail, so only people the owner wrote to are known by name, and a name that fits two
// addresses fits none.

/** Reads the addresses of the people the owner writes to that go by a name. */
export function createAddressBook(
  db: DatabaseSync,
  own: () => ReadonlySet<string>
): (name: string) => string[] {
  const mails = db.prepare(
    "SELECT DISTINCT sha256, name FROM name_keys WHERE phonetic_key = ?"
  )
  const names = db.prepare(
    "SELECT role, name FROM name_keys WHERE sha256 = ? ORDER BY rowid"
  )
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const sent = db.prepare("SELECT 1 FROM mail_sent WHERE sha256 = ?")
  const wroteTo = db.prepare(
    `SELECT 1 FROM mail_addresses a JOIN mail_sent s ON s.sha256 = a.sha256
     WHERE lower(trim(a.address)) = ? AND a.role = 'to' LIMIT 1`
  )
  const authorOf = authorReader(db, own)
  return (name) => {
    const words = tokenize(name)
    const key = soundex(words[0] ?? "")
    if (key === null) return []
    const fits = (other: string): boolean => {
      const held = new Set(tokenize(other))
      return words.every((word) => held.has(word))
    }
    const found = new Set<string>()
    for (const row of mails.all(key)) {
      if (!fits(String(row["name"]))) continue
      const sha256 = String(row["sha256"])
      for (const person of namedPeople(
        addresses.all(sha256),
        names.all(sha256)
      )) {
        const address = parseAddress(person.address)
        if (address === null || found.has(address) || !fits(person.name))
          continue
        const theirs =
          person.role === "from"
            ? authorOf(sha256) === address
            : sent.get(sha256) !== undefined
        if (theirs && !own().has(address) && wroteTo.get(address) !== undefined)
          found.add(address)
      }
    }
    return [...found]
  }
}
