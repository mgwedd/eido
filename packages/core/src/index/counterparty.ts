import type { DatabaseSync } from "node:sqlite"
import { containsAddress } from "@eido/gate"

// The display name of an obligation's party, read from the stored mail headers (#1337, #1412).

const MAX_NAME = 100

export type ReplyDirection = "owed" | "waiting"
type Row = Record<string, unknown>

const text = (row: Row, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null

/** Consecutive runs of the same name: ingest stores one name_keys row per token of a name. */
function nameRuns(names: readonly Row[], role: string): string[] {
  const runs: string[] = []
  let last: string | null = null
  for (const row of names) {
    if (text(row, "role") !== role) {
      last = null
      continue
    }
    const name = text(row, "name") ?? ""
    if (name !== last) runs.push(name)
    last = name
  }
  return runs
}

/**
 * The display name of the obligation's party: the address the obligation index chose, which is
 * never one of the owner's own (obligations/replies.ts), matched to the name in the same place of
 * the same header. When the names cannot be lined up with the addresses one to one, or the name
 * holds an address, there is no name.
 */
function counterparty(
  party: string | null,
  addresses: readonly Row[],
  names: readonly Row[],
  direction: ReplyDirection
): string | null {
  if (party === null) return null
  const wanted = party.toLowerCase()
  for (const role of direction === "owed" ? ["from"] : ["to", "cc"]) {
    const held = addresses.filter((row) => text(row, "role") === role)
    const index = held.findIndex(
      (row) => text(row, "address")?.toLowerCase() === wanted
    )
    if (index < 0) continue
    const runs = nameRuns(names, role)
    if (runs.length !== held.length) return null
    const name = runs[index]?.trim() ?? ""
    // Nor is there one that is too long: half of a number in it would no longer read as one.
    return name === "" || name.length > MAX_NAME || containsAddress(name)
      ? null
      : name
  }
  return null
}

/** Everyone a mail's headers name, with the address that goes with the name. */
export function namedPeople(
  addresses: readonly Row[],
  names: readonly Row[]
): { role: string; name: string; address: string }[] {
  return ["from", "to", "cc"].flatMap((role) => {
    const held = addresses.filter((row) => text(row, "role") === role)
    const runs = nameRuns(names, role)
    if (runs.length !== held.length) return []
    return runs.map((name, place) => ({
      role,
      name,
      address: (held[place] && text(held[place], "address")) ?? "",
    }))
  })
}

/**
 * `counterparty` over the index, with its statements prepared once for a run of rows. The party of a
 * text is a handle; its name is the one the owner's contacts give that handle, and only a label.
 */
export function counterpartyReader(
  db: DatabaseSync
): (
  docId: string | null,
  party: string | null,
  direction: ReplyDirection
) => string | null {
  const names = db.prepare(
    "SELECT role, name FROM name_keys WHERE sha256 = ? ORDER BY rowid"
  )
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const contact = db.prepare(
    `SELECT p.name FROM message_facts f
     JOIN message_people p ON p.chat = f.chat AND lower(p.handle) = lower(?)
     WHERE f.sha256 = ?`
  )
  return (docId, party, direction) =>
    text(contact.get(party, docId) ?? {}, "name") ??
    counterparty(party, addresses.all(docId), names.all(docId), direction)
}
