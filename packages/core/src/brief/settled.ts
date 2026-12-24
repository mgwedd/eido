import type { DatabaseSync } from "node:sqlite"
import { coverageLine } from "./coverage"
import { moreText } from "./text"
import type { Brief, BriefLedgerRef, BriefLine } from "./types"

/**
 * True once nothing is left to do about a ledger row: the obligation is done or dismissed, or the
 * extraction is confirmed. A row that is not there is not known to be settled.
 */
function isSettled(db: DatabaseSync, { type, id }: BriefLedgerRef): boolean {
  if (type === "obligation") {
    const row = db
      .prepare("SELECT status FROM obligations WHERE id = ?")
      .get(id)
    return row !== undefined && row["status"] !== "open"
  }
  const row = db
    .prepare("SELECT confirmed_at FROM extractions WHERE id = ?")
    .get(id)
  return row !== undefined && row["confirmed_at"] !== null
}

/**
 * The brief without the lines settled since it was made. A "more" line counts only what is still
 * open, and one with nothing left goes too. The stored row is not touched. A brief stored before
 * "more" lines kept what they count is served with the count it had.
 */
export function withoutSettled(db: DatabaseSync, brief: Brief): Brief {
  const lines = brief.lines.flatMap((line): BriefLine[] => {
    if (line.kind !== "more") return isSettled(db, line.ledger) ? [] : [line]
    if (line.rest === undefined) return [line]
    const { of, refs } = line.rest
    const count = refs.filter((ref) => !isSettled(db, ref)).length
    return count === 0 ? [] : [{ ...line, text: moreText(count, of), count }]
  })
  if (lines.length > 0 || brief.lines.length === 0) return { ...brief, lines }
  return {
    ...brief,
    lines,
    coverageLine: coverageLine(
      brief.coverage,
      false,
      "Everything in this brief is settled."
    ),
  }
}
