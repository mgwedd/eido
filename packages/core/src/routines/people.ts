import type { DatabaseSync } from "node:sqlite"
import { containsAddress } from "@eido/gate"
import { namedPeople } from "../index/counterparty"
import { soundex, tokenize } from "../index/text"
import { parseAddress } from "../propose/draft-recipients"

// Whose address a name in the owner's sentence stands for (ADR 0026). Anyone can call themselves
// anything in a mail, so a name counts only where the owner put it: in a mail they sent. An answer
// is left out, because the name in it is copied from the mail it answers. A name that fits two
// addresses fits none.

/** Reads the addresses that the owner wrote to under a name. */
export function createAddressBook(
  db: DatabaseSync,
  own: () => ReadonlySet<string>
): (name: string) => string[] {
  const mails = db.prepare(
    `SELECT DISTINCT n.sha256, n.name FROM name_keys n
     JOIN mail_sent s ON s.sha256 = n.sha256 JOIN document_text t ON t.sha256 = n.sha256
     WHERE n.phonetic_key = ? AND n.role IN ('to', 'cc')
       AND t.in_reply_to IS NULL AND coalesce(t.references_json, '[]') = '[]'`
  )
  const names = db.prepare(
    "SELECT role, name FROM name_keys WHERE sha256 = ? ORDER BY rowid"
  )
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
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
        if (
          address !== null &&
          person.role !== "from" &&
          !own().has(address) &&
          !containsAddress(person.name) &&
          fits(person.name)
        )
          found.add(address)
      }
    }
    return [...found]
  }
}
