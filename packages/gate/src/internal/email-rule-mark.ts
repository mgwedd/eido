import type { DatabaseSync } from "node:sqlite"
import type { EmailRule } from "./assistant/email-rules"
import { append } from "./audit"
import { payloadHash } from "./canonical"

// The audit row written once for each email that one of the owner's signed rules lets go without
// the passkey (ADR 0019, decision 9), with the rule as the last part of its name so Activity can
// say which. The daily limit is counted from these rows, so a restart does not reset it, and the
// executor sends no unapproved email without one.

const PREFIX = "intent.email_rule."

/** Records that `rule` let this exact email go. Runs in the transaction that stores the email. */
export function markEmailLetGo(
  db: DatabaseSync,
  intentId: string,
  hash: string,
  rule: EmailRule
): void {
  append(db, {
    actor: "policy",
    action: `${PREFIX}${rule}`,
    target: intentId,
    detailHash: payloadHash({ payload_hash: hash }),
  })
}

/** How many emails went without the passkey after `since`. */
export function emailsLetGoSince(db: DatabaseSync, since: string): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE substr(action, 1, ?) = ? AND ts > ?"
    )
    .get(PREFIX.length, PREFIX, since)
  return Number(row?.["n"])
}

/** Whether a rule let this exact email go: the same intent, with the same payload. */
export function letGoByEmailRule(
  db: DatabaseSync,
  intentId: string,
  hash: string
): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM audit_log WHERE target = ? AND actor = 'policy' AND substr(action, 1, ?) = ? AND detail_hash = ?"
      )
      .get(
        intentId,
        PREFIX.length,
        PREFIX,
        payloadHash({ payload_hash: hash })
      ) !== undefined
  )
}
