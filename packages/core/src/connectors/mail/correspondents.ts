import type { DatabaseSync } from "node:sqlite"

/**
 * Domains the owner has corresponded with in one mail source: every sender and recipient domain in
 * its stored mail that raised no signal itself, so a phishing sender cannot make its own domain
 * familiar.
 */
export function correspondentDomains(
  db: DatabaseSync,
  source: string
): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT lower(substr(a.address, instr(a.address, '@') + 1)) AS domain
       FROM mail_addresses a JOIN documents d ON d.sha256 = a.sha256
       WHERE d.source = ? AND a.role IN ('from', 'to', 'cc')
         AND NOT EXISTS (SELECT 1 FROM mail_message_signals s WHERE s.sha256 = a.sha256)`
    )
    .all(source)
  return new Set(rows.map((r) => String(r["domain"])))
}
