import type { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { decidePending } from "./intents"
import type { SettledReason } from "./settled-reasons"

// A proposal whose to-do or reminder is already as it asks leaves the queue by itself. The gate
// decides this only from what Things or Reminders answered a read the gate made: core can ask for
// a read, never say what it found, so it cannot take a proposal away from the owner. It is only
// ever a withdrawal: the intent ends `rejected` by `system`, and nothing runs.

/** What each kind may be let go for. An edit or a new date still means something on a finished to-do. */
const LETS_GO: Readonly<
  Partial<Record<Intent["kind"], readonly SettledReason[]>>
> = {
  "things.complete_todo": ["todo_completed", "todo_canceled"],
  "things.cancel_todo": ["todo_completed", "todo_canceled"],
  "apple.reminder_complete": ["reminder_completed"],
}

/**
 * How long after its card was opened, or it was proposed, a proposal is left alone. Opening a card
 * issues the nonce the passkey signs, so a proposal is not pulled away while it is read or signed.
 */
export const OPENED_HOLD_MS = 10 * 60_000

export type Waiting = {
  intentId: string
  /** The to-do or reminder it names. */
  itemId: string
  reasons: readonly SettledReason[]
  nonce: string
  /** Opened or proposed within `OPENED_HOLD_MS`, so it stays for now. */
  held: boolean
}

/** The waiting proposals the gate could let go. */
export function waitingOnItems(
  db: DatabaseSync,
  app: "things" | "apple",
  now: number
): Waiting[] {
  const heldSince = new Date(now - OPENED_HOLD_MS).toISOString()
  return db
    .prepare(
      `SELECT i.id, i.payload_json, i.current_nonce, n.issued_at > ? AS held
       FROM intents i JOIN approval_nonces n ON n.nonce = i.current_nonce
       WHERE i.state = 'pending' AND i.kind LIKE ?
       ORDER BY i.created_at ASC, i.rowid ASC`
    )
    .all(heldSince, `${app}.%`)
    .flatMap((row) => {
      const checked = validateIntent(JSON.parse(String(row["payload_json"])))
      if (!checked.ok) return []
      const { kind, args } = checked.value
      const reasons = LETS_GO[kind]
      if (reasons === undefined || !("id" in args) || args.id === undefined)
        return []
      return [
        {
          intentId: String(row["id"]),
          itemId: args.id,
          reasons,
          nonce: String(row["current_nonce"]),
          held: row["held"] === 1,
        },
      ]
    })
}

/**
 * Withdraws the waiting proposals about the items in `settled`, by item id. Each is decided only
 * while it still holds the nonce it was found with, and its audit row is written with it. It never
 * throws: a read that Things or Reminders answered must not fail because of the proposals.
 */
export function letGoSettled(
  db: DatabaseSync,
  app: "things" | "apple",
  settled: ReadonlyMap<string, SettledReason>,
  now: number
): void {
  if (settled.size === 0) return
  try {
    for (const waiting of waitingOnItems(db, app, now)) {
      const reason = settled.get(waiting.itemId)
      if (waiting.held || reason === undefined) continue
      if (waiting.reasons.includes(reason))
        decidePending(db, waiting.intentId, "rejected", "system", {
          reason,
          nonce: waiting.nonce,
        })
    }
  } catch {
    // They stay in the queue, and the next answer about the item tries again.
  }
}
