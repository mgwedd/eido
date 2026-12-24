import type { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import { approvedRecipients, plainAddress } from "./assistant/email-rules"
import type { WorkAccess } from "./assistant/work"

// The mail that eido sent without asking the owner (ADR 0023). It lands in their sent folder like
// any other, and core takes a mail there as proof that they wrote to someone. An agent whose email
// went under a rule could so put its own recipient among those the owner has written to, and be
// given their mail. Core is told which mails those are and leaves them out.

export type UnaskedMails = NonNullable<WorkAccess["unasked"]>["mails"]

/** What the poll's schema takes. With more, core is told nothing and then counts nobody as known. */
export const MAX_UNASKED_MAILS = 2000

/** The changes that put a mail in the owner's sent folder. A draft lands there when they send it. */
const SENDS = JSON.stringify(["email.send", "email.reply", "email.forward"])

/**
 * Every mail that went, or may have gone, without the owner's passkey. One that went only to people
 * the owner has approved an email to is left out: it says nothing new about them.
 */
export function mailsSentUnasked(db: DatabaseSync): UnaskedMails | undefined {
  const rows = db
    .prepare(
      `SELECT i.payload_json, a.started_at, e.upstream_ref
       FROM intents i
       JOIN execution_attempts a ON a.intent_id = i.id AND a.direction = 'execute'
       LEFT JOIN executions e ON e.intent_id = i.id
       WHERE i.kind IN (SELECT value FROM json_each(?))
         AND NOT (i.tier = 'approval' AND EXISTS (
           SELECT 1 FROM approvals p WHERE p.intent_id = i.id AND p.decision = 'approved' AND p.bundle_hash = i.payload_hash))
       ORDER BY a.started_at`
    )
    .all(SENDS)
  if (rows.length === 0) return []
  const known = approvedRecipients(db)
  const vouched = (json: unknown): boolean => {
    const intent = validateIntent(JSON.parse(String(json)))
    return (
      intent.ok &&
      intent.value.kind === "email.send" &&
      intent.value.args.to.every((address) =>
        known.has(plainAddress(address)?.toLowerCase() ?? "")
      )
    )
  }
  const mails = rows
    .filter((row) => !vouched(row["payload_json"]))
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
