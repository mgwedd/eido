/** SQL predicate for current searchable documents; callers alias documents as `d`. */
export const LIVE_DOCUMENT_PREDICATE = `(d.source NOT IN ('drive', 'files', 'proton-drive', 'things', 'apple-eventkit', 'messages', 'upload') OR EXISTS (
  SELECT 1 FROM document_heads h
  WHERE h.source = d.source AND h.source_ref = d.source_ref AND h.sha256 = d.sha256
))`

/**
 * SQL for when a document happened; callers alias document_text as `t`. A moment, or a calendar date
 * where there is no time: a to-do, or an all-day event, whose stored midnight is the Mac's. A mail
 * whose date line is blank has none.
 */
export const OCCURRED_AT = `CASE WHEN EXISTS (
  SELECT 1 FROM calendar_event_facts e WHERE e.sha256 = t.sha256 AND e.all_day = 1
) THEN substr(t.occurred_at, 1, 10) ELSE nullif(t.occurred_at, '') END`
