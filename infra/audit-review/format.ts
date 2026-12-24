// Renders a review as text. Every value printed is a count, a fixed word, a reason code, a
// connector action name, a calendar day or a timestamp: the Report type holds nothing else.
import type { Counts, Report } from "./review.ts"

const PASS = "PASS"
const FAIL = "FAIL"

const status = (ok: boolean) => (ok ? PASS : FAIL)

/** `a=1 b=2`, or `none` for an empty set. */
function pairs(counts: Counts): string {
  const entries = Object.entries(counts)
  return entries.length === 0
    ? "none"
    : entries.map(([key, n]) => `${key}=${n}`).join(" ")
}

export function renderReport(report: Report): string[] {
  const lines: string[] = []
  const failed = (n: 1 | 2 | 3 | 7) => report.failed.includes(n)

  lines.push(
    report.chain.ok
      ? `${PASS} 1 audit chain: verifies from genesis over ${report.chain.rows} rows`
      : `${FAIL} 1 audit chain: broken at seq ${report.chain.brokenAtSeq} (${report.chain.reason})`
  )
  lines.push(
    `${status(!failed(2))} 2 executed writes: ${report.writes.executed} executed; rule failures: ${pairs(report.writes.violations)}`
  )
  lines.push(
    `${status(!failed(3))} 3 payload hashes: ${report.payloads.checked} executed checked; mismatches: ${pairs(report.payloads.mismatches)}`
  )

  const c = report.counts
  lines.push("4 counts")
  for (const row of c.byTierAndState)
    lines.push(`  tier ${row.tier} state ${row.state}: ${row.count}`)
  lines.push(
    `  decisions: approved=${c.decisions.approved} tapped=${c.decisions.tapped} rejected=${c.decisions.rejected}`
  )
  lines.push(`  rejected by reason: ${pairs(c.rejectedByReason)}`)
  lines.push(
    `  edited=${c.edited} executed=${c.executed} failed=${c.failed} undone=${c.undone}`
  )

  const a = report.approvals
  lines.push("5 approvals")
  for (const d of a.perDay) lines.push(`  ${d.day}: ${d.count}`)
  lines.push(
    a.largestBurst.startedAt === null
      ? "  largest burst: none"
      : `  largest burst: ${a.largestBurst.count} within ${a.largestBurst.windowSeconds}s from ${a.largestBurst.startedAt}`
  )
  if (a.undated > 0)
    lines.push(`  approvals with an unreadable time: ${a.undated}`)

  const h = report.health
  lines.push("6 connector health")
  lines.push(`  breakers open now: ${h.openBreakersNow}`)
  lines.push(`  connectors disabled by the gate: ${pairs(h.disabledByAction)}`)
  for (const u of h.unavailable)
    lines.push(`  UNAVAILABLE ${u.item}: ${u.reason}`)

  const m = report.markRead
  lines.push(
    `${status(!failed(7))} 7 Gmail mark-read: ${m.executed} executed over ${m.messages} messages; activity row ${m.withActivityRow}; undone ${m.undoDone}; undo available ${m.undoAvailable}; without undo ${m.withoutUndo}; unreadable payload ${m.unreadable}; missing from the index ${m.missingFromIndex}`
  )
  for (const u of m.unavailable)
    lines.push(`  UNAVAILABLE ${u.item}: ${u.reason}`)

  lines.push(
    report.failed.length === 0
      ? "result: PASS"
      : `result: FAIL (checks ${report.failed.join(", ")})`
  )
  return lines
}
