import type { DatabaseSync } from "node:sqlite"
import type { GateAccessInForce } from "@eido/schemas"
import { approvedRecipients, plainAddress } from "./assistant/email-rules"
import { intactIntent } from "./stored-intent"

// The mail that eido sent without asking the owner (ADR 0023). It lands in their sent folder like
// any other, and core takes a mail there as proof that they wrote to someone. An agent whose email
// went under a rule could so put its own recipient among those the owner has written to, and be
// given their mail. Core is told which mails those are and leaves them out. The same goes for one
// with a stand-in in it, though the owner approved it (ADR 0025): what an agent is given of somebody's
// mail from then on would say whom the stand-in stands for (`approvedRecipients`).

export type UnaskedMails = NonNullable<GateAccessInForce["unasked"]>["mails"]

/** What the poll's schema takes. With more, core is told nothing and then counts nobody as known. */
const MAX_UNASKED_MAILS = 2000

/** The changes that put a mail in the owner's sent folder. A draft lands there when they send it. */
const SENDS = JSON.stringify(["email.send", "email.reply", "email.forward"])

/**
 * Every mail that went, or may have gone, without the owner's passkey or with a stand-in in it. One
 * without the passkey that went only to people the owner has approved an email to is left out: it
 * says nothing new about them.
 */
export function mailsSentUnasked(db: DatabaseSync): UnaskedMails | undefined {
  const rows = db
    .prepare(
      `SELECT i.payload_json, i.payload_hash, i.wording, a.started_at, e.upstream_ref
       FROM intents i
       JOIN execution_attempts a ON a.intent_id = i.id AND a.direction = 'execute'
       LEFT JOIN executions e ON e.intent_id = i.id
       WHERE i.kind IN (SELECT value FROM json_each(?))
         AND NOT (i.wording IS NULL AND i.tier = 'approval' AND EXISTS (
           SELECT 1 FROM approvals p WHERE p.intent_id = i.id AND p.decision = 'approved' AND p.bundle_hash = i.payload_hash))
       ORDER BY a.started_at`
    )
    .all(SENDS)
  if (rows.length === 0) return []
  const known = approvedRecipients(db)
  const vouched = (row: Record<string, unknown>): boolean => {
    // Whether one with a stand-in is on the list must not hang on whom it went to.
    if (row["wording"] !== null) return false
    const intent = intactIntent(row)
    return (
      intent?.kind === "email.send" &&
      intent.args.to.every((address) =>
        known.has(plainAddress(address)?.toLowerCase() ?? "")
      )
    )
  }
  const mails = rows
    .filter((row) => !vouched(row))
    .map((row) => {
      const ref = row["upstream_ref"]
      return {
        at: String(row["started_at"]),
        ...(typeof ref === "string" && ref !== "" && ref.length <= 998
          ? { ref }
          : {}),
      }
    })
  return mails.length > MAX_UNASKED_MAILS ? undefined : mails
}
