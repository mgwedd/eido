import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { IntentClient } from "@eido/gate"
import { writeQueueFor } from "../db/write-queue"
import type { Note } from "../propose/noted"
import type { TriageEvent } from "./store"

// One guard for every path that proposes a `confirm.field` card: the triage tick and the
// POST /extractions/confirm-card route. A field has at most one pending card, whichever path
// proposes first, because both look for a pending card and record theirs inside this guard.

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS deferred_confirm_cards (
  extraction_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (extraction_id, field)
)`

/** `deferred_confirm_cards` holds the one intent a field's card is, kept before it is proposed. */
export const confirmCardNote = (
  db: DatabaseSync,
  extractionId: number,
  field: string,
  now: Date
): Note => ({
  store: (intentId) =>
    writeQueueFor(db).run(() => {
      db.exec(CREATE_TABLE)
      db.prepare(
        "INSERT INTO deferred_confirm_cards (extraction_id, field, intent_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (extraction_id, field) DO UPDATE SET intent_id = excluded.intent_id, created_at = excluded.created_at"
      ).run(extractionId, field, intentId, now.toISOString())
    }),
  forget: (intentId) =>
    writeQueueFor(db).run(() => {
      db.prepare("DELETE FROM deferred_confirm_cards WHERE intent_id = ?").run(
        intentId
      )
    }),
})

const chains = new WeakMap<DatabaseSync, Map<string, Promise<unknown>>>()

/**
 * Runs `work` once every earlier call for the same extraction field on this database has settled
 * (a failure of an earlier call does not stop it). The caller records the card it proposes before
 * `work` returns, so the next caller finds it.
 */
export async function withConfirmFieldGuard<T>(
  db: DatabaseSync,
  extractionId: number,
  field: string,
  work: () => Promise<T>
): Promise<T> {
  const key = `${String(extractionId)}:${field}`
  const byField = chains.get(db) ?? new Map<string, Promise<unknown>>()
  chains.set(db, byField)
  const before = byField.get(key) ?? Promise.resolve()
  const run = before.then(work, work)
  byField.set(key, run)
  try {
    return await run
  } finally {
    if (byField.get(key) === run) byField.delete(key)
  }
}

/** The extraction and field a confirm-field event stands for, or undefined for any other event. */
export function confirmFieldTarget(
  event: TriageEvent
): { extractionId: number; field: string } | undefined {
  if (event.kind !== "confirm-field" || !/^ext:[1-9]\d*$/.test(event.ref))
    return undefined
  return { extractionId: Number(event.ref.slice(4)), field: event.fireId }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  )
}

/** Intent ids already proposed for the field, by the route and by triage. */
function knownIntentIds(
  db: DatabaseSync,
  extractionId: number,
  field: string
): string[] {
  const ids: string[] = []
  if (hasTable(db, "deferred_confirm_cards")) {
    const row = db
      .prepare(
        "SELECT intent_id FROM deferred_confirm_cards WHERE extraction_id = ? AND field = ?"
      )
      .get(extractionId, field)
    if (row !== undefined) ids.push(String(row["intent_id"]))
  }
  if (hasTable(db, "events")) {
    for (const row of db
      .prepare(
        `SELECT intent_id FROM events
         WHERE kind = 'confirm-field' AND ref = ? AND fire_id = ?
           AND disposition = 'card' AND intent_id IS NOT NULL
         ORDER BY decided_at DESC`
      )
      .all(`ext:${String(extractionId)}`, field))
      ids.push(String(row["intent_id"]))
  }
  return ids
}

/**
 * The intent the gate still holds as a pending confirm.field for this field, among those the
 * route and triage recorded, else undefined. Call it inside `withConfirmFieldGuard`.
 */
export async function pendingConfirmCard(
  db: DatabaseSync,
  gate: Pick<IntentClient, "status">,
  extractionId: number,
  field: string
): Promise<string | undefined> {
  for (const id of knownIntentIds(db, extractionId, field)) {
    try {
      const status = await gate.status(id)
      if (status.kind === "confirm.field" && status.state === "pending")
        return status.id
    } catch (error) {
      // The gate no longer knows the intent (its store was reset): it holds nothing. Any other
      // failure, including an unreachable gate, is the caller's to report.
      if (!(error instanceof GateRequestError && error.status === 404))
        throw error
    }
  }
  return undefined
}
