import type { DatabaseSync } from "node:sqlite"
import type { CoreApiBrief, CoreApiError, SourceSpan } from "@eido/schemas"
import { getBrief, getLatestBrief, withoutSettled } from "../brief/index"
import type { Brief, BriefLine } from "../brief/index"
import { isCalendarDate } from "../brief/local-time"
import { looksPaid } from "../ledger/looks-paid"

/** GET /brief/latest and GET /brief/:date (#480). */
export const BRIEF_PATH = /^\/brief\/([^/]+)$/

export type BriefRouteResult =
  | { ok: true; body: CoreApiBrief }
  | { ok: false; code: CoreApiError["error"]["code"]; message: string }

function toLine(line: BriefLine): CoreApiBrief["lines"][number] {
  if (line.kind === "deferred") return line
  if (line.kind === "more")
    return {
      kind: line.kind,
      text: line.text,
      count: line.count,
      ledger: line.ledger,
      ...(line.deferred === undefined ? {} : { deferred: line.deferred }),
    }
  const span: SourceSpan = {
    start: line.source.start,
    end: line.source.end,
    ...(line.source.messageId === undefined
      ? {}
      : { message_id: line.source.messageId }),
    ...(line.source.page === undefined ? {} : { page: line.source.page }),
  }
  return {
    kind: line.kind,
    text: line.text,
    ledger: line.ledger,
    source: { documentId: line.source.docSha256, span },
    ...(line.reply === undefined ? {} : { reply: line.reply }),
    ...(line.detail === undefined
      ? {}
      : {
          detail: {
            text: line.detail.text,
            cites: line.detail.cites.map((cite) =>
              "messageId" in cite
                ? { messageId: cite.messageId }
                : { documentId: cite.docSha256, page: cite.page }
            ),
          },
        }),
  }
}

function toBody(brief: Brief): CoreApiBrief {
  return {
    id: brief.id,
    date: brief.forDate,
    generatedAt: brief.generatedAt,
    windowStart: brief.windowStart,
    windowEnd: brief.windowEnd,
    lines: brief.lines.map(toLine),
    coverage: brief.coverage,
    coverageLine: brief.coverageLine,
  }
}

/**
 * The lines, each open bill the bank seems to show as paid saying so. The line stays, and so does
 * its place: the brief leaves out a bill only once the owner closed it.
 */
function withLooksPaid(
  db: DatabaseSync,
  lines: CoreApiBrief["lines"]
): CoreApiBrief["lines"] {
  const idOf = (line: CoreApiBrief["lines"][number]): number | undefined =>
    line.kind !== "more" && line.ledger.type === "obligation"
      ? Number(line.ledger.id)
      : undefined
  const paid = looksPaid(
    db,
    lines.flatMap((line) => idOf(line) ?? [])
  )
  return lines.map((line) => {
    const payment = paid.get(idOf(line) ?? 0)
    return payment === undefined || line.kind === "more"
      ? line
      : { ...line, looksPaid: payment }
  })
}

/** The gate's count of approvals waiting; throws when the gate cannot answer. */
export type PendingApprovals = () => Promise<number>

/**
 * Serves the stored brief named by a path that matched BRIEF_PATH: "latest" or a local date.
 * The latest brief is what the owner reads all day, so lines settled since it was made are left out
 * of it, and a bill the bank seems to show as paid says so; a brief asked for by date is the record of
 * that morning, as stored.
 * The latest brief also carries how many approvals wait right now (#40), a count with no text, so
 * a missed push never hides a decision. When the gate cannot answer, the field is left out and
 * the brief is served as before.
 */
export async function briefRoute(
  db: DatabaseSync,
  match: RegExpExecArray,
  pendingApprovals?: PendingApprovals
): Promise<BriefRouteResult> {
  let key: string
  try {
    key = decodeURIComponent(match[1] ?? "")
  } catch {
    return { ok: false, code: "bad_request", message: "malformed date" }
  }
  if (key !== "latest" && !isCalendarDate(key)) {
    return {
      ok: false,
      code: "bad_request",
      message: "date must be a calendar date, YYYY-MM-DD",
    }
  }
  const brief = key === "latest" ? getLatestBrief(db) : getBrief(db, key)
  if (brief === undefined) {
    return { ok: false, code: "not_found", message: "no such brief" }
  }
  const body = toBody(key === "latest" ? withoutSettled(db, brief) : brief)
  if (key === "latest") body.lines = withLooksPaid(db, body.lines)
  if (key === "latest" && pendingApprovals !== undefined) {
    try {
      body.pendingApprovals = await pendingApprovals()
    } catch {
      // The brief is still worth serving without the count.
    }
  }
  return { ok: true, body }
}
