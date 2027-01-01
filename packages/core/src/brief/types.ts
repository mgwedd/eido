import type { Cite } from "../digest/types"

/** Where a line's facts come from in the ledger. */
export type BriefLedgerRef = {
  type: "obligation" | "extraction"
  id: string
}

/** The quote the ledger row was read from. */
export type BriefSource = {
  docSha256: string
  messageId?: string
  page?: number
  start: number
  end: number
}

/** One item of the brief. Its text is built by code from ledger fields; no model writes it. */
export type BriefItemLine = {
  text: string
  kind: "overdue" | "due" | "changed" | "needs-you"
  ledger: BriefLedgerRef
  source: BriefSource
  /** A reply owed or waited on; the row links the replies list. */
  reply?: boolean
  /** The first line of a cached digest of the same document or thread, with its cites. */
  detail?: { text: string; cites: Cite[] }
}

/** What a "more" line counts: replies only, dated obligations only, or a mix. */
export type BriefMoreKind = "replies" | "due" | "items"

/**
 * Replaces the items beyond a limit and links the full list: the replies page when every one of
 * them is a reply, else the ledger.
 */
export type BriefMoreLine = {
  text: string
  kind: "more"
  count: number
  ledger: { type: "ledger" | "replies" }
  /** Set on the line that closes the deferred list. */
  deferred?: boolean
  /** What the count stands for, so it can be recounted when some of it is settled. Never served. */
  rest?: { of: BriefMoreKind; refs: BriefLedgerRef[] }
}

/**
 * An item triage deferred to the brief instead of showing it as a card. It links the ledger entry
 * the event's `ref` names; the entry carries the source. Limited by `maxDeferred`, not `maxLines`.
 */
export type BriefDeferredLine = {
  text: string
  kind: "deferred"
  ledger: BriefLedgerRef
  reply?: boolean
}

export type BriefLine = BriefItemLine | BriefMoreLine | BriefDeferredLine

/** What came in for extraction in the window, and how much of it was looked through. */
export type BriefCoverage = {
  messagesRead: number
  messagesTotal: number
  documentsRead: number
  documentsTotal: number
  windowStart: string
  windowEnd: string
  /** Ledger rows left out because they have no usable source. */
  skipped: number
}

export type Brief = {
  id: string
  /** Local calendar date, YYYY-MM-DD. */
  forDate: string
  generatedAt: string
  windowStart: string
  windowEnd: string
  lines: BriefLine[]
  coverage: BriefCoverage
  /** "Looked through N new messages and M documents since yesterday", built from `coverage`. */
  coverageLine: string
}

export type BriefConfig = {
  /** IANA timezone the brief's date and delivery time are read in. */
  timezone: string
  /** Local delivery time, `HH:MM`. */
  time: string
  /** Open obligations due within this many days of today are listed. */
  dueWithinDays: number
  /** Most lines a brief holds from the ledger, including the "more" line; deferred lines come on top. */
  maxLines: number
  /** Most lines in the deferred list, including its "more" line. */
  maxDeferred: number
  /** An unconfirmed extraction field scoring below this is listed as "needs you". */
  confirmThreshold: number
}

export const DEFAULT_BRIEF_CONFIG: Omit<BriefConfig, "timezone"> = {
  time: "07:00",
  dueWithinDays: 14,
  maxLines: 8,
  maxDeferred: 5,
  confirmThreshold: 0.8,
}
