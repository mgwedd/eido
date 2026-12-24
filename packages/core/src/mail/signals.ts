import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailSignals } from "@eido/schemas"
import { MAIL_SIGNAL_KINDS } from "../index/mail-signals"
import type { MailSignalKind } from "../index/mail-signals"

// The sender-authentication checks store only the result word ("fail") as their detail.
const NO_DETAIL: ReadonlySet<MailSignalKind> = new Set([
  "spf_fail",
  "dkim_fail",
  "dmarc_fail",
])

const RANK = new Map<string, number>(
  MAIL_SIGNAL_KINDS.map((kind, index) => [kind, index])
)

const isKind = (value: string): value is MailSignalKind => RANK.has(value)

/** The signals stored for a mail message, most serious first. */
export function storedSignals(
  db: DatabaseSync,
  sha256: string
): CoreApiMailSignals["signals"] {
  return db
    .prepare(
      "SELECT kind, detail FROM mail_message_signals WHERE sha256 = ? ORDER BY detail"
    )
    .all(sha256)
    .flatMap((row) => {
      const kind = String(row["kind"])
      return isKind(kind) ? [{ kind, detail: String(row["detail"]) }] : []
    })
    .sort((a, b) => (RANK.get(a.kind) ?? 0) - (RANK.get(b.kind) ?? 0))
    .map(({ kind, detail }) =>
      NO_DETAIL.has(kind) || detail === "" ? { kind } : { kind, detail }
    )
}
