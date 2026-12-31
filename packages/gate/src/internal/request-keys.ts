import type { DatabaseSync } from "node:sqlite"
import { hashCanonicalString, canonicalize } from "./canonical"

// The name a caller gives a proposal before its first try (#1476). It is stored in the transaction
// that stores the proposal, so after a lost answer or a crash the same request sent again finds
// the one proposal it made, or makes it for the first time. Keys belong to the party that chose
// them: one assistant never meets another's.

export type RequestKey = {
  /** Whose it is where that is not the party that proposes: a routine's steps have keys of their own. */
  of?: string
  key: string
  /** A hash of what was asked for, so a key that comes back for something else is refused. */
  call: string
}

/**
 * The hash of what a caller asked for. A request with no canonical form is refused as a payload
 * whatever its key, so all of those share one.
 */
export function callHash(asked: unknown): string {
  try {
    return hashCanonicalString(canonicalize(asked))
  } catch {
    return hashCanonicalString("")
  }
}

/** The proposal this key names, `other` when it names a different request, or undefined. */
export function findRequestKey(
  db: DatabaseSync,
  party: string,
  { of = party, key, call }: RequestKey
): { intentId: string } | "other" | undefined {
  const row = db
    .prepare(
      "SELECT call_hash, intent_id FROM request_keys WHERE party = ? AND key = ?"
    )
    .get(of, key)
  if (row === undefined) return undefined
  return row["call_hash"] === call
    ? { intentId: String(row["intent_id"]) }
    : "other"
}

/** Gives a stored proposal this key. The caller has checked that the key is free. */
export function bindRequestKey(
  db: DatabaseSync,
  party: string,
  { of = party, key, call }: RequestKey,
  intentId: string
): void {
  db.prepare(
    "INSERT INTO request_keys (party, key, call_hash, intent_id) VALUES (?, ?, ?, ?)"
  ).run(of, key, call, intentId)
}
